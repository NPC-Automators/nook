# Nook Seller-KYC Rebuild — Contract Spec (worker 1: audit + contract)

Status: **AUDIT ONLY — no code changed, nothing pushed.**
Date: 2026-11-29. Author: worker 1 (audit + contract).
Scope: `~/workspace/nook` only. Repo: `cocthree494-sudo/nook`.
Build workers: implement exactly this contract. Do not silently change the
decisions in §5. If a decision proves unworkable, stop and report it —
do not improvise a different gate, status model, or storage layout.

User's order (2026-11-29 voice call): seller login/account fully proper,
frontend + backend, with KYC verification — NID card upload (front/back),
owner photo, short verification video, store name, store certificate /
trade license — then product-update functions properly arranged,
self-tested end-to-end, git pushed. Plus demo sellers with complete seller
info in the DB (clearly demo-marked) so he can inspect the full structure.

**SUPERSEDING ORDER (2026-11-29 ~19:25 voice call, recorded in MEMORY.md
after this contract was first drafted): build the seller-account creation
options FIRST, then create demo accounts THROUGH those options (not via
seed / direct DB); the 1000-image demo products must also go through the
real workflow — option → demo account → verify each account → upload
images from that account — never show them directly via direct seed; after
any image/product upload, test + verify first, then git push. This
overrides the seed-based demo plan wherever this contract previously said
"seed demo sellers". See §6.5 (rewritten) and §4.4 (admin bootstrap is the
single unavoidable exception — there is no UI that creates the first
admin — flagged for parent confirmation).**

---

## 1. Current state (all verified by reading the code)

### 1.1 Registration — 5 steps, no KYC, store live instantly

- Entry: `public/commerce.html` is a shell only (47 lines, loads
  `suite.js` / `seller.js`); all seller UI is rendered by
  `public/market-assets/seller.js`.
- Registration page: `sellerRegisterPage()` — `seller.js:599-676`.
  Steps (pill, `seller.js:606`): 1 Account, 2 Store type, 3 Agreement,
  4 Store info, 5 Payout & setup. Step forms at `seller.js:613` (step 1),
  `:631` (step 2), `:639` (step 3), `:643` (step 4), `:653` (step 5).
- Submit handler: `sellerSubmit("seller-register", …)` — `seller.js:1981-2140`.
  Step 5 builds the payload (`seller.js:2097-2111`) and calls
  `POST /api/v1/seller/register`.
- Backend: `POST /api/v1/seller/register` (public, no auth) —
  `backend/src/routes/seller.rs:63,267-397`. Validation in
  `backend/src/models/seller.rs:249-350` (`validate_register`), password via
  shared `validate_password` (`backend/src/auth.rs:245-263`: 8–128 chars,
  common-password denylist; Argon2id hash). Creates `users` row
  (role `seller`) + `stores` row in one transaction, returns
  `{user, store, token}` (`RegisterResponse`, `models/seller.rs:389-394`).
- **Stores are created `status='active'` immediately. There is NO approval
  flow and NO "pending approval" state** — stated explicitly in the code
  comment at `routes/seller.rs:308-317` (B4-06: "`pending` was a dead
  fiction while pending stores could already sell"). The register page
  itself says so (`seller.js:671-673`: "On Nook there is no review wait —
  stores open immediately").
- Drafts: `POST/GET /api/v1/seller/register/draft`
  (`routes/seller.rs:64,399-494`), table `seller_drafts`
  (`migrations/004_seller.sql`), step `CHECK (step BETWEEN 1 AND 5)`,
  64 KB cap per step, 30-day TTL, password-like keys scrubbed
  (`scrub_draft_data`, `routes/seller.rs:407-430`; frontend mirror
  `scrubDraft`, `seller.js:230-240`). Drafts are JSON only — files and
  `data:` URLs are stripped by design, so KYC files can never live in a draft.
- Login: shared buyer/seller login `POST /api/v1/auth/login`
  (`routes/auth.rs:395-430`), JWT via `AuthUser` extractor
  (`backend/src/auth.rs:143-208`, role re-read live from DB).
  No separate seller password — register page copy says this
  (`seller.js:558`). One-click demo seller login in `auth.js:17-19,66-90`
  (demo-seller@nook.demo / Demo-Seller-2026!, real JWT, no bypass).

### 1.2 What the registration form collects but the server DROPS (real bug)

Backend migration `011_seller_registration_profile.sql` added columns and
`validate_register` (`models/seller.rs:322-348`) validates them and
`register()` stores them (`routes/seller.rs:324-360`):
`stores.country` (from migration 010), `seller_type` ('Individual' |
'Business'), `company_name`, `company_address`, `tax_number`, `rep_name`,
`rep_id`, `brand_auth`, `brand_type` ('Own brand' | 'Other brands' |
'Both'), `categories` (JSON array, max 3). `StoreView`
(`models/seller.rs:359-388`) returns all of them; `store_view_from_row`
(`routes/seller.rs:170-204`) reads them best-effort.

**But the frontend step-5 payload (`seller.js:2097-2111`) sends ONLY
`{account, store_type, agreement_accepted, store, payout}` — it never
sends `country`, `seller_type`, `company_*`, `tax_number`, `rep_*`,
`brand_auth`, `brand_type`, or `categories`.** Everything typed in steps
1–2 is silently discarded on submit. The step-1/2 copy even claims the
opposite of reality ("the seller API does not store a country field yet",
`seller.js:614`; "Business-enterprise fields … kept in your draft only",
`seller.js:622`; "Category admission is not enforced … (Phase 3)",
`seller.js:635`) — those notes are now FALSE and must be corrected, not
just the payload.

Also collected but never sent anywhere:
- Step 4 business-license picker: `uploadField("licenseData", …)`
  (`seller.js:653` area, helper `seller.js:431-434`) — local-only data URL,
  max 300 KB, hidden field, explicitly "NOT sent to the server, no
  licence-upload endpoint exists yet". `scrubDraft` strips it
  (`seller.js:235` drops `licensedata` / `data:` strings).
- Step 1 email-verification code field (`seller.js:616`): no email service
  exists, no code is sent, format-only. Out of scope for KYC (do not build
  email verification in this rebuild).

### 1.3 KYC: missing entirely (verified by repo-wide grep)

A case-insensitive grep for `kyc|nid|trade_license|trade license|
certificate` across `backend/src`, `public/market-assets`,
`public/commerce.html`, `backend/migrations`, `SELLER-SPEC.md` returns
**zero KYC hits** (only unrelated `verified_purchase` review markers).
Facts:
- No KYC table, column, endpoint, UI string, or status exists.
- No NID field exists. Closest existing fields: `stores.rep_id`
  (migration 011, "legal representative — ID / passport number",
  stored as **plain text**) and `stores.tax_number` (plain text).
- No verification-video handling exists anywhere; no video upload exists
  anywhere in the codebase.
- No admin UI exists. No admin account exists anywhere: no admin seed,
  no `admin@…` address, no endpoint creates role `admin`
  (role exists only in the `users.role` CHECK, migration 001).
  `is_admin()` / admin bypass already exist in seller routes
  (`routes/seller.rs:116-121,143-168`) but no admin can log in today.
- `SELLER-SPEC.md:127` calls step 4 "submitted for review" — copy only;
  no review flow backs it.

### 1.4 Seller Center — what already exists

`sellersPage` / `sellerPage()` (`seller.js:547-576`): sidebar + tabs
(dashboard/overview, products, inventory, orders 6 statuses, returns/
disputes, promotions/coupons, analytics, messages, finances 5% fee,
shipping templates, performance, DS Centre, API docs, settings, staff,
domains, payments, guides). Data loading `refreshSellerTab`
(`seller.js:103-155`) from real API endpoints. Overview welcome line
(`seller.js:574`): "Welcome to Nook! Your store is live." — no
verification state is shown anywhere. Store profile page
`storeProfilePage()` (`seller.js:1013-1040`): name/description/city save
to server via `PATCH /store`; banner/logo/announcement/featured are
browser-only (no API fields — out of scope here).

### 1.5 Store profile read/update (backend)

- `GET /api/v1/seller/store` (`routes/seller.rs:65,495-505`) → full
  `StoreView` (incl. all 011 fields).
- `PATCH /api/v1/seller/store` (`routes/seller.rs:65,506-583`,
  `UpdateStoreRequest` `models/seller.rs:412-434`): name (3–40),
  description, phone (BD mobile), address, payout method/account
  (re-validated via `validate_payout`); **slug immutable (400 if
  supplied non-empty)**. Does NOT accept any 011 profile field
  (`seller_type`, `company_*`, `tax_number`, `rep_*`, `brand_*`,
  `categories`, `country`) — a seller cannot correct those after
  registration today.

### 1.6 Product create / update — backend is solid; frontend is wired

Backend (`routes/seller.rs`):
- `POST /api/v1/seller/products` → 201 (`:67,1043-1053`); `POST /products/bulk`
  max 500 (`:68,1054-1085`); `GET /products/:id` (`:69-73,1086-1121`);
  **`PATCH /products/:id` (`:69-73,1244-1505`)** — full merged validation
  (B4-07/B4-15: re-validates merged current+patch incl. variants and
  discount coherence; sub must belong to category); variant sync preserves
  UUIDs in place (no delete-all); attributes/images replaced when supplied.
  `UpdateProductRequest` (`models/seller.rs:780-814`): category, sub, name,
  description, price, original, discount, stock, brand, choice,
  free_shipping, max_per_shopper, status (`active`|`draft`), attributes,
  variants, images — all optional.
- `DELETE /products/:id` (`:1506-1541`): soft delete; 409 if a
  non-cancelled order references the product.
- `POST /products/:id/images` (`:75,1122-1243`): multipart field `image`,
  jpg/png/webp only, **5 MB cap enforced while streaming**
  (`MAX_IMAGE_BYTES`, `uploads.rs:25`), **magic-byte check**
  (`image_extension_from_bytes`, `uploads.rs:48-66`) — Content-Type alone
  is never trusted. 201 `{url, filename, size_bytes, content_type}`.
  Stored as `<uuid>.<ext>` under `backend/uploads/` (gitignored via
  `backend/.gitignore` `/uploads`), served by `GET /uploads/:file`
  (`uploads.rs:110-145`) with `nosniff` + `sandbox` + `inline`, filename
  allow-list. **Axum's 2 MiB default body limit is DISABLED on the seller
  router** (`routes/seller.rs:98-113`) so the handler's own 5 MB 400 can
  surface — any new KYC upload route under this router inherits that.
- Auth/ownership on every seller endpoint: `require_seller` (role
  `seller`|`admin`, `:121-123`); `check_store_ownership` → 403
  "this record belongs to another store" (`:153-168`); missing product →
  404. **No endpoint checks store status or any verification state —
  there is nothing to check against yet.**
- `GET /products` list, `PATCH /inventory/:product_id`,
  `PATCH /inventory/variants/:variant_id` exist (`:76-81`).

Frontend (`seller.js`):
- Product edit modal `productEditModal()` (`:1494-1541`): 5 tabs (Basic,
  Price & dimensions, Logistics, Detail, Other settings); name/brand/
  category/subcategory/photo URL + file upload, price/original, up to 3
  variant groups with per-option stock/price-delta, specs (max 4),
  description, free-shipping/Choice, published↔draft.
- Submit `sellerSubmit("seller-product", …)` (`:2206-2289`): builds payload,
  `PATCH /products/:id` for edits / `POST /products` for new, then
  `uploadProductImage()` (`:261-293`, raw `fetch` multipart because
  `api.js` is JSON-only) if a `photoFile` File is present.
  File survival depends on `suite.js:3918`
  (`Object.fromEntries(new FormData(form, …))` — File objects DO pass
  through) and the `instanceof File` check at `seller.js:2263`. The
  "no upload attempted" fallback comment (`seller.js:2263-2265`) must be
  verified end-to-end by the test worker — see §7.
- Known browser-only gaps (NOT part of this rebuild unless the test
  worker proves they break saving): SKU codes, per-variant weight/
  dimensions, tiered pricing, MOQ, package weight/dimensions,
  processing days, shipping-template binding, marketing images, product
  video — all labelled "kept in this browser only — the seller API has
  no field yet (Phase 3)" in the modal. Do not expand scope to these.

### 1.7 Public visibility (what a KYC gate must respect)

`backend/src/routes/products.rs:364-367` (`PUBLIC_PRODUCT`):
public listings require `p.deleted = 0 AND p.status = 'active'`;
storefront/store-list queries additionally require `s.status = 'active'`
(`products.rs:712,724,732-733,804,869,881`). There is no KYC term in any
public query today. **Decision in §5 keeps this intact** and gates at
publish-time instead of rewriting public queries.

### 1.8 Demo seller today

- `backend/src/seed.rs:81-137` (`seed_demo_seller`, constants `:78-83`):
  one demo seller, `demo-seller@nook.demo` / `Demo-Seller-2026!`,
  name "Demo Seller", store "Demo Store", slug `demo-store`, type
  `marketplace`, status `active`. Created only with `SEED_DEMO_USERS=1`
  (`bin/seed.rs:66-73`); idempotent; password never reset on re-runs.
  Store row has NO 011 profile fields set (all NULL) — incomplete seller
  info, which is exactly what the user asked to fix.
  **Per the superseding order (§6.5), this seed path is retired by the
  rebuild — demo accounts come only from the real-workflow runbook.**
- `backend/BACKEND.md:53-68` documents it. `auth.js:17-19,66-90`
  one-click demo login (real JWT).
- Catalog seed (`seed_products`, `seed.rs:196-320`) attaches the 725
  products to `demo-store` via `ensure_catalog_store` (`:150-195`).

### 1.9 Stale on-disk DB — build/test workers must read this

`backend/nook.db` on disk (438 KB, 2026-11-28) is **stale/empty**: a
read-only copy shows only migrations 001–006 applied and **0 users,
0 stores, 0 products**. The 725-product catalog and demo seller from
commit `814e6ad1` are NOT in this file. Do not assume it is the live DB.
All backend work and tests must run against a fresh DB
(`connect_and_migrate` applies 001–013, then seed) in `/tmp`, never by
writing `backend/nook.db`. Real `backend/nook.db` stays untouched.

---

## 2. Gaps vs the user's order (checklist)

| # | Ordered | Today | Fix (section) |
|---|---------|-------|---------------|
| G1 | NID front/back upload | Nothing; no endpoint, no storage, no UI | §3, §4, §6 |
| G2 | Owner photo upload | Nothing | §3, §4, §6 |
| G3 | Short verification video upload | Nothing; no video handling anywhere | §3, §4, §6 |
| G4 | Store certificate / trade license upload | Local-only 300 KB data-URL picker, never sent (`seller.js:431-434,653`) | §3, §4, §6 |
| G5 | KYC verification status (pending/review/approved/rejected) | No status exists; store is `active` at once | §3, §5 |
| G6 | Admin/owner review (approve/reject) | No admin account, no endpoints, no UI (endpoints only per order) | §4.4 |
| G7 | Registration must actually save steps 1–2 profile fields | Backend supports them (011); frontend payload drops them (§1.2) | §6.1 |
| G8 | Seller full-profile read incl. verification | `GET /store` returns `StoreView` but no KYC block | §4.2 |
| G9 | Product-update functions properly arranged | Backend PATCH is complete (§1.6); missing only the KYC publish gate + frontend stale-copy fixes | §4.5, §6.4 |
| G10 | Demo sellers with complete seller info, demo-marked | One demo seller, profile fields all NULL, no KYC | §6.5, §3.4 |
| G11 | Login/account "fully proper" | Login works (shared JWT); seller has no way to see/fix their verification or 011 profile fields after registering | §4, §6 |

Out of scope (do not build): email-verification codes (no email service),
admin UI, SKU/weight/tiered-pricing/MOQ/shipping-template product fields,
banner/logo storefront fields, payment gateways, NID-number OCR/validation.

---

## 3. DB design — migration `013_seller_kyc.sql` (next after 012)

File: `backend/migrations/013_seller_kyc.sql`. Follow existing conventions:
`CREATE TABLE IF NOT EXISTS`, `TEXT` ids (uuid), `datetime('now')`
defaults, `CHECK` enums, plain `ALTER TABLE` (migrations run once).
All new columns/tables nullable-or-defaulted so the migration runs cleanly
on the seeded DB and on a fresh DB.

### 3.1 `seller_kyc` — one row per store (the verification record)

```sql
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
```

- `status` enum (exact strings, do not rename): `pending`
  (registered / documents incomplete or awaiting first review),
  `under_review` (all required documents present, awaiting admin decision),
  `approved`, `rejected` (with `rejection_reason` — required on reject,
  see §4.4).
- `submitted_at`: set when the seller's document set first becomes complete
  (all required kinds present, §3.3); updated on resubmit.
- `reviewed_by` / `reviewed_at`: set by the admin review endpoint only.
- A row is created lazily: on registration (status `pending`) AND/OR on
  first KYC upload (upsert) — build worker picks one path and documents it;
  `GET /kyc` must return `pending` with zero documents for a store with no
  row (do not 404).
- Existing stores (incl. `demo-store`) get NO row from the migration;
  the seed (§3.4) backfills demo rows. `GET /kyc` treats a missing row as
  `pending`. **Do NOT mass-approve existing stores in the migration.**

### 3.2 `seller_kyc_documents` — one row per uploaded file

```sql
CREATE TABLE IF NOT EXISTS seller_kyc_documents (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN
        ('nid_front', 'nid_back', 'owner_photo',
         'verification_video', 'trade_license')),
    file_path TEXT NOT NULL,          -- relative path under uploads/kyc/, e.g. kyc/<store_id>/<uuid>.jpg
    file_name TEXT NOT NULL,          -- stored filename only, e.g. <uuid>.jpg (never the client filename)
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    is_demo INTEGER NOT NULL DEFAULT 0,   -- 1 only for runbook-created demo placeholder files
    superseded_at TEXT,               -- set when a newer upload of the same kind replaces this row
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_store ON seller_kyc_documents(store_id);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_store_kind ON seller_kyc_documents(store_id, kind);
```

- One CURRENT row per (store, kind): uploading a new file of the same kind
  marks the previous current row `superseded_at = datetime('now')` (keep
  the row and the file — audit trail; do not delete). "Current" =
  `superseded_at IS NULL`.
- `file_path` is the only file locator. Never store a public URL:
  KYC files are NEVER served by `GET /uploads/:file` (see §3.3).

### 3.3 Files — where they live, sizes, types

- Directory: `backend/uploads/kyc/<store_id>/` (under the existing
  gitignored `/uploads`, `backend/.gitignore`). Stored name
  `<uuid>.<ext>`; extension derived from verified bytes, never from the
  client filename (same rule as `uploads.rs:9-16`).
- Images — `nid_front`, `nid_back`, `owner_photo`, `trade_license`:
  jpg/png/webp only, **max 5 MB each** — reuse `MAX_IMAGE_BYTES`,
  `image_extension()` and `image_extension_from_bytes()` from
  `uploads.rs` unchanged. `trade_license` may also be a PDF — **decision:
  NO PDF in v1** (keeps one validation path and one private serve path;
  sellers photograph/scan the certificate as an image). If the user later
  demands PDF, it is a separate change (magic bytes `%PDF`, serve with
  `application/pdf`, same private endpoint).
- Video — `verification_video`: **mp4 or webm only, max 50 MB**.
  Validate by magic bytes, not Content-Type: MP4 = bytes 4–7 `ftyp`
  (box size at 0–3); WebM = EBML header `1A 45 DF A3`. Add a
  `video_extension_from_bytes()` next to `image_extension_from_bytes()`
  in `uploads.rs` with unit tests (real signatures + script/HTML/GIF
  negatives, mirroring the existing tests). **No duration check server-side
  in v1** (no ffmpeg in the backend); frontend advises ≤ 60 s and the
  upload UI shows the selected file's duration when the browser can read
  it. Record this limit in the contract file's test notes (§7).
- Required kinds for a complete set (all five): `nid_front`, `nid_back`,
  `owner_photo`, `verification_video`, `trade_license`. `trade_license`
  is required for Business sellers; for Individual sellers it is
  required too in v1 per the user's order ("store certificate / trade
  license" with no exception stated) — an individual without one uploads
  their trade license if they have one, otherwise the same slot accepts
  the shop/store certificate; the kind name stays `trade_license`.
  Do not invent a per-seller-type exemption without the user's say-so.
- Serving: **private only** — `GET /api/v1/seller/kyc/documents/:id/file`
  (§4.2), owner-seller or admin only, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: sandbox`, `Content-Disposition: inline`,
  same headers as `serve_upload`. `serve_upload` (`uploads.rs:110-145`)
  must NOT be extended to KYC paths: it rejects non-image extensions and
  takes no auth, so a KYC video would 404 there and KYC images would be
  public there. KYC files must be unreachable via `/uploads/…` — the
  test worker verifies a direct `/uploads/kyc/…` guess returns 404.
- Multipart limits: the seller router already disables Axum's default
  body limit (`routes/seller.rs:98-113`); the KYC upload handler must
  enforce its own streaming caps (5 MB images / 50 MB video, bail as soon
  as the running total passes the cap, mirroring `upload_product_image`).

### 3.4 NID-number handling rule (security — do not weaken)

- **Do NOT add any `nid_number` / national-ID-number column, and do NOT
  accept an NID number in any request body in v1.** Verification is
  document-image based only: the NID card photo is the evidence.
- Rationale: a plaintext queryable national-ID column is a breach-scale
  liability and the user never asked for the number, only the card upload.
- Pre-existing exposure (flag, do not extend): `stores.rep_id`
  (migration 011) already stores a legal-representative ID/passport number
  as plain text, and `stores.tax_number` likewise. Do not copy that
  pattern for NID. Do not add hashing of `rep_id` in this rebuild
  (separate migration decision); just do not make it worse.
- Never log file bytes, never echo a stored file path outside the
  owner/admin responses, never include KYC file paths in any public
  storefront/product response.

### 3.5 Demo data — NOT seeded (superseding order 2026-11-29 ~19:25)

Demo KYC rows + placeholder files are created **through the real
registration + KYC + review workflow (§6.5), never by migration 013 and
never by `seed.rs`**. The migration creates no demo rows. `seed.rs` must
not gain demo-KYC code. Demo document rows carry `is_demo = 1` and their
files are visibly labelled DEMO placeholders (see §6.5).

---

## 4. Backend endpoint spec

Base: `/api/v1/seller` (nested in `backend/src/main.rs:95`).
Envelope: existing `{data: …}` / `{error: {code, message}}`
(`backend/src/error.rs`: `bad_request`, `unauthorized`, `forbidden`,
`not_found`, `conflict`; 401/403/404/400/409 as today).
Auth: `AuthUser` extractor (Bearer JWT); `require_seller` for seller
endpoints, `require_role(&auth, &["admin"])` for review endpoints.
All new handlers live in `backend/src/routes/seller.rs` (same file as the
rest of the seller API); new types in `backend/src/models/seller.rs`.
Tests: unit tests in `models/seller.rs` + handler tests in
`routes/seller.rs` (existing pattern — in-file `#[cfg(test)]` modules
using a temp-DB pool), plus the manual checklist in §7.

### 4.1 `POST /api/v1/seller/kyc/documents` — upload one KYC document

- Auth: seller (own store). Multipart, one file per call.
- Fields: `kind` (text, one of §3.2 — required, validated first),
  `file` (the file field; name it `file`, NOT `image` — distinct from the
  product-image field so the two handlers can never be confused).
- Validation order (return the first failure): auth 401 → store exists
  (seller without a store: 404 `store not found`, same as `get_store`) →
  `kind` valid (400) → file present, non-empty (400) → type/size by §3.3
  (400 `unsupported …` / `… too large (max 5 MB)` / `… too large
  (max 50 MB)`; video with image magic bytes and vice versa → 400) →
  store file, insert row, supersede previous current row of same kind.
- Side effects: if this upload completes the required set (all 5 kinds
  have a current row) and status is `pending` or `rejected`, set status
  `under_review` and `submitted_at = datetime('now')`, `updated_at` likewise.
  If status is `approved`, an upload does NOT change status (approved
  sellers re-uploading a document stay approved; a resubmit flow is not
  needed for them). If status is `under_review`, a replacement upload
  keeps `under_review` and refreshes `submitted_at`.
- Response: `201 {data: {id, store_id, kind, file_name, content_type,
  size_bytes, is_demo: false, created_at}}` — **no `file_path`, no URL**.
  The file is retrievable only via §4.2's file endpoint.
- Rejected sellers re-uploading: allowed; status stays `rejected` until
  they call resubmit (§4.3) with a complete set — resubmit is the explicit
  "I'm ready for review again" signal. (Upload alone must not silently
  flip `rejected` → `under_review`; the seller must confirm.)

### 4.2 `GET /api/v1/seller/kyc` + file serve + profile read

- `GET /api/v1/seller/kyc` — auth seller (own store).
  Response `200 {data: {store_id, status, rejection_reason,
  submitted_at, reviewed_at, reviewed_by, updated_at,
  documents: [{id, kind, file_name, content_type, size_bytes, is_demo,
  created_at}], missing_kinds: ["nid_back", …], can_resubmit: bool}}`.
  `missing_kinds` = required kinds with no current row.
  `can_resubmit` = status is `rejected` AND `missing_kinds` is empty.
  Missing `seller_kyc` row → status `pending`, empty documents (not 404).
- `GET /api/v1/seller/kyc/documents/:id/file` — auth seller-or-admin.
  Seller: 404 unless the document belongs to their own store (404, never
  403, so document ids cannot be used as an existence oracle — same rule
  as the IPR-report lookups in migration 010). Admin: any store.
  Serves bytes with the §3.3 headers; unknown id → 404; superseded
  documents remain servable (audit).
- `GET /api/v1/seller/store` — **extend, do not add a new endpoint**:
  add a `kyc` object to `StoreView` (`models/seller.rs:359-388`):
  `kyc: {status, rejection_reason, submitted_at, reviewed_at}` (nulls
  when no row — status serialises as `"pending"`). This is the "seller
  full-profile read": one call gives store + 011 profile fields + KYC
  status. `fetch_store` / `store_view_from_row` (`routes/seller.rs:170-204`)
  must read the `seller_kyc` row (LEFT JOIN or second query).
- `PATCH /api/v1/seller/store` — extend `UpdateStoreRequest`
  (`models/seller.rs:412-434`) with the optional 011 fields
  (`country`, `seller_type`, `company_name`, `company_address`,
  `tax_number`, `rep_name`, `rep_id`, `brand_auth`, `brand_type`,
  `categories`), validated by the same rules as `validate_register`
  (caps + enums + max 3 categories) and stored on the store row.
  Slug stays immutable (existing 400). This closes G11: a seller can fix
  their profile after registration.

### 4.3 `POST /api/v1/seller/kyc/resubmit` — seller asks for re-review

- Auth: seller (own store). No body (or `{}`).
- Allowed only when status is `rejected` and the document set is complete
  (`missing_kinds` empty). Success → status `pending`→ immediately
  `under_review` (decision: resubmit lands directly in `under_review`,
  since the set is complete by construction; `submitted_at` /
  `updated_at` refreshed; `rejection_reason` cleared to NULL so a stale
  reason never shows after resubmission). Response `200 {data: <same
  shape as GET /kyc>}`.
- Errors: status `approved` → 409 `kyc already approved`;
  status `pending`/`under_review` with complete set → 409
  `kyc already under review`; incomplete set → 400
  `missing documents: <kinds>`; no store → 404.

### 4.4 Admin/owner review endpoints (endpoints only — NO admin UI)

All require role `admin` (401 unauthenticated, 403 non-admin — a seller
calling these gets 403 `forbidden`). Mounted in the same seller router.

- `GET /api/v1/seller/admin/kyc?status=&page=&per_page=` — list
  verification records, default `status` filter unset = all, newest
  `submitted_at` first (NULLs last). Pagination: same `page`/`per_page`
  defaults as the seller order list (`default_page` 1, `default_per_page`
  20 — `routes/seller.rs:233-250` pattern). Response
  `200 {data: {items: [{store_id, store_name, store_slug, owner_email,
  status, rejection_reason, submitted_at, reviewed_at, reviewed_by,
  documents: [{id, kind, file_name, size_bytes, is_demo, created_at}]}],
  total, page, per_page, total_pages}}`. No file bytes in the list.
- `GET /api/v1/seller/admin/kyc/:store_id` — one record, same shape as a
  list item. Unknown store → 404.
- `POST /api/v1/seller/admin/kyc/:store_id/review` — body
  `{decision: "approve" | "reject", reason?: string}`.
  - `approve`: only from `pending` or `under_review` (from `rejected` →
    409; from `approved` → 409 `already approved`). Sets status
    `approved`, `rejection_reason = NULL`, `reviewed_by = <admin user id>`,
    `reviewed_at = datetime('now')`, `updated_at`. Response 200, the
    record shape.
  - `reject`: only from `pending` or `under_review`. `reason` is
    **required** (non-empty, max 500 chars) → 400 otherwise. Sets status
    `rejected`, `rejection_reason = reason`, reviewer fields as above.
  - `decision` anything else → 400. Unknown store → 404.
  - **Review does NOT change `stores.status`.** The store stays `active`;
    the KYC gate works at publish time (§4.5), not by suspending the store.
- Admin bootstrap (required, else these endpoints are uncallable):
  no admin account exists today (§1.3), and **no UI can create the first
  admin** (registration only creates role `seller`). This is the single
  unavoidable exception to the "no seed / direct DB" order (§6.5): the
  operator creates the demo admin once via a documented one-off step —
  a small `cargo run --bin seed -- --create-demo-admin` style CLI flag
  or a documented manual SQL + Argon2-hash step, run once by the operator,
  never on server start, never in the taxonomy/catalog seed path.
  Credentials: `admin@nook.demo` / `Demo-Admin-2026!`, role `admin`,
  name "Demo Admin". Document in `backend/BACKEND.md` next to the demo
  seller, same "clearly demo-only, never in production" wording.
  **Parent to confirm this exception with the user** — the alternative
  (no admin at all) makes the review endpoints uncallable.
  Tests create admin rows directly in their temp DBs (test-only, not a
  product path). Do NOT auto-create an admin on server start.

### 4.5 Product-update gating (the KYC enforcement point) + fixes

**Decision (do not change silently): gate at publish time, not at store
creation.** Rationale: stores are created `active` today and the 725-product
demo catalog must keep serving; flipping store creation to `pending`
would break the demo store, the catalog seed, and every existing test that
registers then lists products. The gate is:

- `POST /products`, `POST /products/bulk`, and `PATCH /products/:id`
  where the resulting status would be `active`: require the owning
  store's KYC status to be `approved`. Otherwise **403 with code
  `forbidden` and message `seller verification (KYC) is required before
  publishing products`** (exact message — frontend keys off it).
  - Drafts are always allowed: create with `status: "draft"` (or omitted
    → see below) works for any KYC status, so a pending seller can prepare
    listings.
  - `PATCH` that does not touch status and does not publish (e.g. price
    edit on an already-`active` product): allowed — the product is already
    live; do not strand sellers mid-edit. Only a transition INTO `active`
    (from `draft`, or create-as-active) is gated.
  - Bulk: per-item — items that would publish without approval go into
    `failed[]` with the same message; draft items succeed. Do not fail the
    whole batch.
- `insert_product` (`routes/seller.rs:733-866`): today a create without
  `status` defaults to… — build worker must read `insert_product` and
  `validate_product` (`models/seller.rs:522-692`) and record the actual
  default; **contract rule: a create that does not specify `status` is
  treated as `draft` for an unapproved seller and as `active` only for an
  approved seller** (i.e. the gate applies to the *effective* resulting
  status, never to a silent default that would bypass it). If the current
  default is `active`, the build worker changes the defaulting to go
  through the gate — this is the one deliberate behaviour change to
  `insert_product`, and it must be covered by a test.
- No change to public product/storefront queries (§1.7): they already
  require `p.status='active'` + `s.status='active'`; a gated seller's
  products are `draft`, so they never appear publicly. Do not add a KYC
  term to public queries.
- No other product-endpoint change is needed: PATCH validation, variant
  sync, image upload, soft delete were all verified complete (§1.6).
  **Do not "fix" `update_product` beyond the gate** — it is the most
  carefully-built handler in the file (merged validation, UUID-preserving
  variant sync).

### 4.6 What is NOT built (explicit non-goals)

- No `PUT /products/:id` (PATCH only, as today). No product delete
  endpoint change. No KYC delete endpoint (supersede-on-reupload only).
- No NID-number field/endpoint (§3.4). No PDF for trade license (§3.3).
- No email verification, no admin UI, no change to the 5% fee, payout,
  orders, disputes, coupons, or checkout.

---

## 5. Decisions the build workers must follow (summary)

1. Migration `013_seller_kyc.sql` (§3.1–3.2); tables `seller_kyc` +
   `seller_kyc_documents`; status enum exactly
   `pending | under_review | approved | rejected`.
2. Files under `backend/uploads/kyc/<store_id>/<uuid>.<ext>`; images
   jpg/png/webp ≤ 5 MB (reuse `uploads.rs` helpers); video mp4/webm ≤ 50 MB
   with new magic-byte check; **private serve only** via
   `GET /kyc/documents/:id/file` (owner/admin); never via `/uploads/:file`.
3. No NID-number column or field, ever, in v1 (§3.4).
4. Gate at publish time (§4.5): drafts always allowed; publishing
   (`active`) requires KYC `approved` → 403 otherwise with the exact
   message. `stores.status` is NOT changed by KYC review.
5. Registration stays 5 steps + KYC as a NEW step 6 (see §6.1) — store is
   still created `active`, KYC proceeds after registration with the
   returned JWT. Drafts stay steps 1–5 only (files cannot be drafted).
6. Review is endpoints-only; admin bootstrap is a documented one-off
   operator step (§4.4 — parent to confirm this single exception). No
   admin UI.
7. **Demo sellers and demo products are created ONLY through the real
   workflow — registration + KYC upload + admin review + product
   create/upload from that account (§6.5). Never via seed or direct DB.
   `seed.rs` must not gain demo sellers/KYC; the existing
   `seed_demo_seller` path is retired by the build worker (see §6.5).**
8. `GET /store` gains the `kyc` block; `PATCH /store` gains the 011
   fields (§4.2). Registration payload must finally send the 011 fields
   (§6.1).
9. **Build order (user's order 2026-11-29 ~19:25): frontend first, then
   backend, then product-update functions properly arranged; self-test
   that login actually works and data actually flows. After any
   image/product upload: test + verify first, then git push.**
10. **Seed-vs-workflow (§6.6): `seed-catalog.json` is source data only;
    the site shows ONLY products created through the real workflow
    (register → KYC verify → login → create product with image → live).
    Never run `--catalog` to populate a database the user will see, and
    never run the workflow importer on top of seed-direct products.**

---

## 6. Frontend change list (file by file)

### 6.1 `public/market-assets/seller.js` — registration (biggest change)

- `sellerRegisterPage()` (`:599-676`):
  - Steps become 6: `["Account", "Store type", "Agreement", "Store info",
    "Payout & setup", "Verification (KYC)"]`. Pill, step diagram
    (§"Start selling in 5 steps" heading + the 5-item `<ol>` at `:671`),
    and the "Your store opens immediately" note must all be updated to
    match the new flow (see §6.1 note on copy below).
  - Step 6 form ("Verification (KYC)"): five file inputs, one per kind —
    NID front, NID back, owner photo, verification video
    (`accept="video/mp4,video/webm"`), store certificate / trade license —
    each with: accepted types + size limit text, client-side type/size
    check before upload, per-file progress state (uploading / done /
    error), and a thumbnail/filename confirmation after each successful
    upload. Uploads go through a new `uploadKycDocument(kind, file)`
    helper (raw `fetch` multipart, mirroring `uploadProductImage`,
    `:261-293`) — NOT through `api()` (JSON-only) and NOT through the
    draft system (files are stripped by `scrubDraft`, `:230-240`).
    KYC step is skippable ("Upload later from Seller Center") — a seller
    may finish registration and complete KYC afterwards; skipping must not
    block store creation. Show the status returned by `GET /kyc` after
    the step.
  - Step 4: **delete** the `uploadField("licenseData", …)` local-only
    license picker (replaced by the step-6 trade-license upload).
    Step 1/2: correct the stale copy — delete "the seller API does not
    store a country field yet" (`:614`), "kept in your draft only
    (Phase 3)" (`:622`), "Category admission is not enforced … (Phase 3)"
    (`:635`) and replace with accurate text (fields are saved on
    registration).
  - Copy rule for the "opens immediately" notes: keep them honest — the
    store opens immediately BUT products can only be *published* after KYC
    approval; drafts can be prepared at once. Exact approved wording:
    "Your store opens immediately. You can prepare draft listings right
    away; publishing goes live after verification (KYC) is approved."
    Replace the step-diagram item 02 ("Wait for review approval — On Nook
    there is no review wait…", `:671`) with a KYC item.
- `sellerSubmit("seller-register", …)` (`:1981-2140`):
  - Step-5 payload (`:2097-2111`): **add the dropped 011 fields** —
    `country`, `seller_type`, `company_name`, `company_address`,
    `tax_number`, `rep_name`, `rep_id`, `brand_auth`, `brand_type`,
    `categories` (from the `catplan_*` checkboxes, max 3) — mapped from
    the existing draft keys (`draft.country`, `draft.sellerType`,
    `draft.companyName`, …). This is a bug fix, not a new feature.
  - Step 6 submit: no registration call (account already exists — the
    step-5 call returned the token); uploads happen per-file on selection
    (or on "Continue"), then navigate to the Seller Center verification
    tab. "Skip for now" navigates there too.
  - Keep the step-5 deep-link guard (`:2058-2067`) and extend it: step 6
    requires a completed registration (a stored token / API store).
- Seller Center (`sellerPage()`, `:547-576`; `content()`, `:1409-1457`):
  - **Status banner** at the top of every Seller Center tab (next to the
    store name): KYC status chip — `Pending` (amber, "Upload your
    documents"), `Under review` ("We are reviewing your documents"),
    `Approved` (green, "Verified seller"), `Rejected` (red + reason +
    "Resubmit" link). Data from `GET /kyc` (cached in `apiCache`, same
    pattern as `refreshSellerTab`, `:103-155`). A rejected/pending seller
    must see the reason and the next action, not a bare chip.
  - **New tab `verification`** (sidebar group, next to Store profile):
    full KYC page — status card (status, submitted/reviewed dates,
    rejection reason when present), document list (kind label, filename,
    size, upload date, "View" link opening the private file endpoint in a
    new tab, `is_demo` badge for demo rows), re-upload per kind, and a
    Resubmit button (enabled only when `can_resubmit`, calls
    `POST /kyc/resubmit`). After any upload/resubmit, refresh the banner.
  - Overview tab (`overviewPage`, `:693-720`): change "Your store is
    live." (`:574`) to reflect KYC state when not approved (e.g. "Your
    store is open — complete verification to publish products.").
  - Store profile page (`storeProfilePage`, `:1013-1040`): add a KYC
    summary line linking to the verification tab; keep the rest unchanged.
- Product edit modal (`productEditModal`, `:1494-1541`) + submit
  (`:2206-2289`):
  - No field changes. When the seller picks Published (`status active`)
    while KYC is not approved, show the gate message inline before
    submitting ("Publishing needs approved verification — save as Draft
    for now") and force the save as `draft` if they proceed; surface the
    backend 403 message verbatim if it still occurs (do not swallow it).
  - Verify the `photoFile` upload-after-save path end-to-end (see §7) —
    the modal comment claims uploads happen after save; the test worker
    must prove a selected file actually lands in `product_images`.
  - Do NOT touch the browser-only extras (SKU/weight/tiers/MOQ) — out of
    scope (§1.6).

### 6.2 `public/market-assets/api.js` — add KYC helpers (no other change)

- Add `uploadKycDocument(kind, file)` — raw `fetch` multipart
  (`FormData` with fields `kind` + `file`), Bearer token, same
  `{data}`-unwrap / `ApiError` shape and 401 handling as
  `uploadProductImage` in `seller.js:261-293` (do not put it in `api.js`'s
  `api()` — that helper is JSON-only and stringifies bodies).
- Add `getKyc()`, `resubmitKyc()` thin wrappers over `api()`:
  `GET /api/v1/seller/kyc`, `POST /api/v1/seller/kyc/resubmit`.
- Do not rename existing exports; `api.js` header comment says other
  workers code against its contract.

### 6.3 `public/market-assets/auth.js` — demo logins

- Add one-click login buttons for the two new demo sellers (§6.5) next to
  the existing demo seller button (`:66-90`), same pattern (real JWT
  login, credentials shown in plain sight, "demo account, no real data").
  Keep the existing demo seller button unchanged.

### 6.4 `public/market-assets/suite.js` / `suite-data.js` / `commerce.html`

- `commerce.html`: **no change** (shell only).
- `suite.js`: only if the verification tab needs a route — the Seller
  Center tabs are rendered by `seller.js` (`sellerPage`/`content()`),
  so wire the `verification` tab id there; do not invent a new top-level
  view. If `suite.js` form submission (`:3918`) drops `File` objects
  anywhere on the KYC path, fix it there and note it — the KYC uploads
  use direct `fetch`, so this is expected to be a no-op.
- `suite-data.js`: no change (mock data must not gain fake KYC records).

### 6.5 Demo-seller plan — REAL WORKFLOW ONLY (superseding order 2026-11-29 ~19:25)

**Demo accounts are created THROUGH the seller-account creation options
built in this rebuild — never via seed, never via direct DB writes.**
The build order is: (1) registration + KYC frontend, (2) backend,
(3) product-update functions, (4) self-test that login works and data
flows, (5) only then create the demo accounts through those options,
verify each, and upload demo products/images from each account.

Mechanism: a runbook script (new file, e.g.
`scripts/create-demo-sellers.sh`, curl against the real API on a running
server — or the equivalent browser walk-through) that, per demo seller,
drives the exact user journey:
`POST /api/v1/seller/register` (full 6-step payload incl. all 011 fields)
→ login `POST /api/v1/auth/login` → upload all 5 KYC kinds via
`POST /api/v1/seller/kyc/documents` with generated DEMO placeholder files
→ admin review via `POST /admin/kyc/:store_id/review` (approve / reject
as specified below) → create a few demo products via
`POST /api/v1/seller/products` + image upload from that account.
The script is idempotent-ish (re-running against an existing demo email
gets the neutral 409 and continues with login). It is a demo-setup
runbook, not a seed: it exercises only public/real endpoints, so it also
serves as the end-to-end proof that the workflow works. Purpose (user's
words): without demo items the site looks empty and he can't grasp the
settings/structure or find issues to fix.

The three demo sellers (all share the documented demo password
`Demo-Seller-2026!`, shown in `auth.js`):

| # | Email | Store (name / slug / type) | 011 profile fields | KYC state |
|---|-------|---------------------------|--------------------|-----------|
| 1 | `demo-seller@nook.demo` (existing account) | Demo Store / `demo-store` / marketplace | Fill completely: country Bangladesh, seller_type Individual, brand_type "Own brand", categories `["women"]` (a real department id — verify against `seed-taxonomy.json`), phone `01XXXXXXXXX`-shaped demo number, address Dhaka | **approved** — full document set, `is_demo=1`, `reviewed_by` = demo admin, `reviewed_at` = creation time. Keeps the 725-product catalog publishable (gate §4.5). |
| 2 | `demo-direct-seller@nook.demo` | Demo Direct Store / `demo-direct-store` / direct | country Bangladesh, seller_type Individual, brand_type "Both", categories `["electronics"]` (verify id), phone, address Dhaka | **pending** — only `nid_front` + `owner_photo` uploaded (incomplete set, `missing_kinds` shows the rest). Seller can finish it live. |
| 3 | `demo-business-seller@nook.demo` | Demo Business Store / `demo-business-store` / marketplace | country Bangladesh, seller_type Business, company_name "Demo Business Ltd.", company_address Dhaka, tax_number "DEMO-TAX-0000", rep_name "Demo Rep", rep_id "DEMO-ID-0000", brand_auth true, brand_type "Other brands", categories `["home-living"]` (verify id) | **rejected** — full document set present, status `rejected`, `rejection_reason` = "Demo rejection — the trade license photo was unreadable. Please re-upload a clearer photo." (`reviewed_by` = demo admin). Demonstrates the resubmit path. |

Rules (hard):
- **Demo KYC documents are clearly-labelled DEMO placeholders — NEVER
  forge realistic-looking NID cards or certificates.** The runbook
  generates them (e.g. a solid-colour PNG with the text
  "DEMO — NOT A REAL DOCUMENT — <kind>" rendered on it); the video is a
  short placeholder mp4 (a few black frames or a minimal valid mp4 built
  by the runbook, documented in the script). Filenames contain `demo-`
  and rows carry `is_demo = 1`.
- **Retire `seed_demo_seller`:** the build worker removes the
  `SEED_DEMO_USERS=1` demo-seller creation from the seed binary path (or
  at minimum disables it and documents it as retired) — demo accounts now
  come only from the runbook. Consequence to handle: the one-click demo
  login (`auth.js`) and `BACKEND.md` must point at the runbook-created
  accounts; a fresh DB has no demo login until the runbook has been run
  once, and the login button's failure text must say so (it already does:
  "exists only when the backend was seeded…" — update that copy to point
  at the runbook). The existing 725-product catalog seed
  (`seed_products` / `ensure_catalog_store`) predates this order; per
  §6.6 it is retired as the display path — `seed-catalog.json` stays as
  the source-data manifest only, and the products are re-created through
  the workflow importer. **No NEW demo products are seeded** — any
  products for demo sellers #2/#3 go through the real product-create +
  image-upload flow from those accounts.
- Demo sellers' stores keep `status='active'` (the KYC gate is at publish
  time, §4.5): the approved demo can publish; the pending/rejected demos
  can only save drafts — which is itself the inspectable behaviour.
- `BACKEND.md` documents all three accounts + the demo admin + the
  runbook command, and the KYC states.
- After any image/product upload from a demo account: test + verify first,
  then git push — this is the blocking gate in §7.0, not a suggestion.

### 6.6 Seed-vs-workflow reconciliation + the full real-workflow sequence (user's order 2026-11-29 ~19:26)

#### The conflict

Commit `814e6ad1` put the 725-product / 1,431-image catalog into the DB
**directly** via `seed_products` (`backend/src/seed.rs:196-320`,
`--catalog backend/seed-catalog.json`): raw SQL inserts into `products` /
`product_variants` / `product_attributes` / `product_images`, attached to
`demo-store`. The user's ~19:26 order says the 1000-image demo products
must ALSO go through the REAL workflow — never shown directly from the
seed. If both paths run, the site would show **two parallel product
populations** (seed-direct + workflow-created) with no way to tell them
apart: `seed_products` writes no provenance marker, so a seed-direct row
is indistinguishable from a workflow row in the DB.

#### Recommendation (recorded decision — build workers follow this)

**Keep `seed-catalog.json` as source-data manifest only; retire the
`--catalog` seed as the display path; re-create the products through the
real seller workflow.**

- **What the user sees on the site is ONLY what came through the real
  workflow.** `seed-catalog.json` remains the data source (names, prices,
  variants, attributes, image lists) but it is never again the mechanism
  that puts rows in the DB on any demo/live database.
- **Fresh databases:** run taxonomy seed only. NEVER run
  `cargo run --bin seed -- --catalog …` to populate a database the user
  will look at. (Taxonomy stays seeded — departments are reference data,
  not seller content — and `seed_products` stays in the codebase as a
  test-fixture helper: its unit tests in `seed.rs` depend on it. Tests
  are not the display path, so keeping the function for tests does not
  violate the order. Update `BACKEND.md` so `--catalog` is documented as
  test-fixture-only, not as the demo-population path.)
- **Databases that already contain seed-direct products:** discard and
  rebuild from scratch (the on-disk `backend/nook.db` is already
  empty/stale per §1.9, so this is the normal case). NEVER run the
  workflow importer on top of a seed-populated DB — it would create
  duplicates, and because seed rows carry no provenance marker there is
  no safe way to delete only the seed-direct rows afterwards. If a
  populated DB must be kept, the whole `products` / `product_variants` /
  `product_attributes` / `product_images` set for `demo-store` is wiped
  first and the wipe is recorded in the run log.
- **The workflow importer** (new script, e.g.
  `scripts/populate-demo-catalog.sh`, or an extension of the §6.5
  runbook — one script, one command, same run): logs in as the verified,
  KYC-approved demo seller (#1, Demo Store) and replays
  `seed-catalog.json` product by product through the REAL endpoints:
  `POST /api/v1/seller/products` (created `active` — the seller is
  approved, so the publish gate passes and listings go live through the
  normal path), then for each image:
  - remote HF URL → passed in the create payload's `images` array (no
    upload needed; the URL is the product image, as today);
  - local file → read from the repo (`public/market-assets/products/…`,
    the image assets being uploaded to the repo in batches) and sent via
    `POST /api/v1/seller/products/:id/images` multipart, exactly as a
    real seller uploads. The returned `/uploads/<uuid>` URL becomes the
    product image.
  - A product whose local image file is **not yet in the repo** is still
    created with whatever images exist (remote URLs always included);
    the missing file is logged to a missing-assets list, reported, and
    never silently hidden. A product with **zero** usable images at all
    is created as `draft` (the UI requires ≥ 1 image; a draft is the
    honest state, not a broken live listing).
- **Idempotency / resumability:** the importer is a 725-product one-off
  over HTTP and will be slow; it must be re-runnable without duplicates
  (check by product name within the store before creating, or keep a
  local state file mapping catalog id → created product id), log a
  per-product result line, and verify in batches under the §7.0 gate
  (verify each batch live before continuing to the next — do not fire all
  725 and check at the end).
- **Demo sellers #2/#3** (pending / rejected) get only a handful of
  products each through the same flow: #2 drafts only (cannot publish —
  the gate proves itself), #3 drafts only until its resubmit is approved
  in the demo. The bulk catalog belongs to the approved Demo Store only.

#### The full real-workflow sequence (the only path to a visible product)

1. Build the seller-account creation options (registration + KYC,
   frontend first, then backend — §5 decision 9).
2. Create each demo account THROUGH those options (§6.5 runbook:
   real `POST /register` → login → KYC document uploads through the real
   endpoints).
3. VERIFY each demo account through the real verification flow (admin
   review endpoints §4.4 → `approved` / `rejected` as specified in §6.5).
4. Upload images/products FROM each verified demo account through the
   real product-creation + image-upload flow (§6.6 importer for the bulk
   catalog; the UI modal for spot checks).
5. Verify live (§7.0 gate) → only then git push.

If any step of that sequence fails — a demo account cannot be created
through the options, KYC upload rejects, review cannot approve, or a
product does not go live — **the options are broken: fix them first.**
Do not work around a broken step with a seed or a direct DB write. That
is the point of the sequence: the demo population IS the end-to-end
self-test of the registration flow.

---

## 7. Test checklist (for the final test worker — run on a /tmp DB copy, never on `backend/nook.db`)

Setup: fresh temp DB → `connect_and_migrate` (001–013) → seed taxonomy
ONLY (no `--catalog` — per §6.6 the catalog is populated through the
workflow importer, never the seed). Server on localhost:3001 (backend) +
:3000 (frontend). All API checks with `curl` and in the real browser
flow; record pass/fail per line.
**Note:** demo sellers themselves are created by the §6.5 runbook (real
workflow), never by the seed — the test worker runs the runbook against
the test server and verifies it, then runs the §6.6 importer for the
catalog.

### 7.0 BLOCKING pre-push gate — verify-before-push (user's order 2026-11-29 ~19:25)

**After uploading ANY image or product, TEST it and VERIFY it BEFORE git
push. No push of unverified uploads — this is a blocking gate, not a
nice-to-have check. If verification fails, fix it first; never push a
broken upload.** This covers every upload: the demo sellers' products,
the §6.6 catalog importer batches, KYC documents, and any one-off product
image added by hand.

Per upload (or per importer batch), ALL of these must pass before push:
- [ ] Product is visible on the **storefront** (store page lists it),
  on its **PDP** (product page renders name, price, images), and in
  **search** (query matching its name returns it).
- [ ] Every image URL the product carries serves **HTTP 200** from the
  backend/frontend (`curl -I` on each URL: 200, an `image/*`
  content-type, non-empty body). A 404/500 image, or an image that only
  exists in the uploader's browser, FAILS the gate.
- [ ] Data is present in the DB: the product row (`status='active'`,
  `deleted=0`), its `product_images` rows, variants and attributes all
  exist for the right `store_id` — checked with a read-only query on a
  copy of the DB, never by editing the live DB.
- [ ] The KYC document case: the document row exists, `GET /kyc` shows
  the kind as present, and the private file endpoint serves it to the
  owner (200) and 404s for another seller.
- [ ] The same product checked in a second, clean browser profile (or
  `curl` with no auth) renders identically — no localStorage-only data
  is standing in for server data.

Gate procedure: the worker runs the checks, records pass/fail per item,
and only then pushes. A failed check blocks the push for that batch; the
fix goes through the same gate again. The §6.6 importer verifies each
batch live before continuing to the next batch — it does not fire all 725
products and check at the end.

### 7.1 Registration → KYC → login
- [ ] Register a new seller via the UI (all 6 steps): step-5 payload
  includes `country/seller_type/company_*/tax_number/rep_*/brand_*/categories`
  (prove via `GET /store` after registering — fields present, not NULL).
- [ ] New store: `GET /store` returns `kyc.status == "pending"`,
  `GET /kyc` returns `pending` + all 5 `missing_kinds`.
- [ ] Login with the new account (email+password) works; wrong password →
  401 `invalid email or password`; bad password at registration
  (`short`, `password123`, 129 chars) → 400 (shared `validate_password`).
- [ ] Duplicate email or slug → 409 neutral message (existing behaviour).

### 7.2 KYC upload / status transitions
- [ ] Upload each kind via the UI; each returns 201 with id/kind/size and
  NO file path/URL in the body; `GET /kyc` reflects it; after the 5th,
  status → `under_review`, `submitted_at` set.
- [ ] Re-upload `nid_front`: old row gets `superseded_at`, new row is
  current; old file still servable by its id (owner only).
- [ ] Wrong file type (e.g. `.txt` or HTML labelled `image/png`) → 400;
  oversized image (> 5 MB) → 400 `image too large (max 5 MB)`; oversized
  video (> 50 MB) → 400; empty file → 400; bad `kind` → 400.
- [ ] Unauthenticated upload / `GET /kyc` → 401; another seller's
  `GET /kyc/documents/:id/file` → 404 (not 403); admin can fetch any.
- [ ] Direct `GET /uploads/kyc/<store>/<file>` → 404 (KYC files are not
  publicly servable).
- [ ] Admin list `GET /admin/kyc` as seller → 403; as demo admin → 200
  with the pending store listed; approve → status `approved`,
  `reviewed_by`/`reviewed_at` set; reject without reason → 400; reject
  with reason → `rejected` + reason stored; approve of an already-approved
  store → 409.
- [ ] Rejected seller: resubmit with incomplete set → 400 naming missing
  kinds; complete the set → resubmit → `under_review`, reason cleared;
  approve → `approved`.

### 7.3 Product create / update (the "properly arranged" proof)
- [ ] Pending seller: create product as `draft` → 201; create as `active`
  → 403 with the exact §4.5 message; bulk with one draft + one active →
  draft succeeds, active lands in `failed[]`.
- [ ] Pending seller: `PATCH` an existing draft → `active` → 403;
  `PATCH` price-only on a draft → 200 (not gated).
- [ ] After approval: create as `active` → 201; `PATCH` draft → `active`
  → 200; product appears on the storefront, PDP, and search.
- [ ] Product edit via the UI modal: change name + price + variant stock +
  add a photo via the file picker → save → `GET /products/:id` shows the
  changes AND the uploaded image URL is in `images[]` (proves the
  upload-after-save path actually delivers the file).
- [ ] Product edit by another seller → 403; unauthenticated → 401;
  delete → soft delete (gone from list, `deleted=1`); delete with a
  non-cancelled order → 409 (existing behaviour, do not regress).
- [ ] Draft product never appears on storefront / PDP / search
  (`PUBLIC_PRODUCT` rule).

### 7.4 Demo sellers (inspectable structure — created via the §6.5 runbook)
- [ ] Run the §6.5 runbook against a fresh test server: all three demo
  sellers are created through `POST /register` + KYC upload + admin
  review (prove it: no direct DB inserts in the runbook — grep it);
  re-running the runbook does not duplicate accounts.
- [ ] One-click logins for all three demo sellers work from the sign-in
  modal; each lands in the Seller Center with the correct store.
- [ ] Demo Store: banner shows Approved; its products are visible publicly.
- [ ] Demo Direct Store: banner shows Pending + missing documents; can
  save a draft, cannot publish (403 with the exact message).
- [ ] Demo Business Store: banner shows Rejected + the demo reason;
  resubmit flow works after re-uploading the trade license.
- [ ] Demo KYC documents open (owner/admin) and are visibly labelled DEMO
  placeholders; no realistic NID/certificate imagery exists anywhere in
  the repo (`grep` the seed + uploads for it).

### 7.5 Full real-workflow sequence — verified live, step by step (§6.6)

Run on a fresh DB (taxonomy only, no `--catalog`). Each step is checked
live before moving to the next; a failure at any step stops the sequence
— fix the options, do not work around with a seed or direct DB write.
- [ ] Step 1 — options built: registration UI shows all 6 steps incl.
  KYC; `POST /register` accepts the full payload incl. 011 fields.
- [ ] Step 2 — demo accounts through the options: the §6.5 runbook
  creates all three demo sellers via `POST /register` + login only
  (grep the runbook: no SQL, no direct DB writes). Each login works and
  lands in the Seller Center with the correct store.
- [ ] Step 3 — verify each account through the real flow: KYC documents
  uploaded via `POST /kyc/documents` (201s, `GET /kyc` reflects them);
  admin review via the review endpoints approves #1, leaves #2 pending
  (incomplete set), rejects #3 with the demo reason. Banner states match
  in the UI for all three.
- [ ] Step 4 — products FROM the verified accounts: the §6.6 importer
  replays `seed-catalog.json` as Demo Store (approved) through
  `POST /products` + `POST /products/:id/images`; a sample of products
  is spot-checked in the UI modal flow too (create one product by hand
  in the browser, with a file-picker image upload).
- [ ] Step 5 — live + gate: every imported batch passes §7.0 (storefront
  + PDP + search + image HTTP 200 + DB rows) before the next batch runs;
  the full catalog count in the DB equals the importer's success count
  (no duplicates: count products for `demo-store` and compare with the
  import log; a second importer run creates zero new products).
- [ ] Negative proof — no parallel population: the DB contains NO
  products that bypassed the workflow (spot-check: pick 5 products at
  random, each has a corresponding importer log line / API-created
  `created_at` after the importer run; `grep` the repo for any other
  product-insert path used on this DB — none).
- [ ] Missing-asset handling: products whose local image file was not
  yet in the repo are listed in the importer's missing-assets report
  (not silently hidden); products with zero usable images are `draft`,
  not live-broken.

### 7.6 Regression (must still pass)
- [ ] `cargo test` (backend) green; existing seller/auth/product tests
  unaffected except tests that register-then-publish — those must be
  updated to approve KYC first (or create as draft) and the change noted.
- [ ] Existing demo seller login + catalog still serve after migration 013
  on a fresh DB **populated via the §6.5 runbook + §6.6 importer** (not
  via `--catalog`).
- [ ] No `backend/nook.db` write during any test (verify mtime/hash before
  and after).

---

## 8. Files touched by later workers (expected)

| File | Change |
|------|--------|
| `backend/migrations/013_seller_kyc.sql` | NEW (§3) |
| `backend/src/uploads.rs` | `video_extension_from_bytes()` + tests (§3.3) |
| `backend/src/models/seller.rs` | KYC types, `StoreView.kyc`, extended `UpdateStoreRequest`, publish-gate helper types (§4) |
| `backend/src/routes/seller.rs` | KYC handlers, admin review handlers, publish gate in create/bulk/update, `fetch_store` KYC join (§4) |
| `backend/src/seed.rs` + `backend/src/bin/seed.rs` | RETIRE `seed_demo_seller` / `SEED_DEMO_USERS` demo-seller creation; add the one-off demo-admin creation step (§4.4); do NOT add demo-KYC or new demo sellers (§6.5) |
| `scripts/create-demo-sellers.sh` | NEW runbook: creates the 3 demo sellers + KYC + reviews + a few demo products purely through real endpoints (§6.5) |
| `scripts/populate-demo-catalog.sh` | NEW importer: replays `seed-catalog.json` through the real product-create + image-upload endpoints as the approved demo seller; resumable, logged, batch-verified (§6.6, §7.0) |
| `backend/BACKEND.md` | Demo accounts + runbook + importer + KYC endpoints; `--catalog` documented as test-fixture-only (§4.4, §6.5, §6.6) |
| `public/market-assets/seller.js` | Step 6 KYC, payload fix, stale-copy fixes, banner + verification tab, publish-gate UI (§6.1) |
| `public/market-assets/api.js` | `uploadKycDocument`, `getKyc`, `resubmitKyc` (§6.2) |
| `public/market-assets/auth.js` | 2 extra demo-login buttons (§6.3) |
| `public/market-assets/suite.js` | Only if the verification tab needs routing help (§6.4) |

## 9. Things I could not verify (flagged, not guessed)

- `insert_product`'s default when `status` is omitted: §4.5 tells the
  build worker to read `insert_product` (`routes/seller.rs:733-866`) and
  `validate_product` (`models/seller.rs:522-692`) and apply the
  effective-status gate rule — I did not re-read those two functions
  line-by-line in this audit.
- The exact `departments` ids for the demo sellers' `categories`
  (e.g. `women`, `electronics`) must be verified against
  `backend/seed-taxonomy.json` by the seed worker; do not invent ids.
- Whether `suite.js:3918`'s `FormData` path is the one that actually
  delivers `photoFile` to `sellerSubmit` in the live browser — the test
  worker must prove it (§7.3), not assume it.
- The live DB behind the running server (if any) is not
  `backend/nook.db` (§1.9); the build worker must confirm where the
  server's `DATABASE_URL` points before any migration is run against a
  live database.
