# Nook Fix-Loop LOOP 2 — Worker L2-B Report: Seller Creation Deep Test + New Demo Seller

Date: 2026-11-30 ~01:21–01:40 Asia/Dhaka. Backend http://127.0.0.1:3001, frontend :3000,
live URL at test time: https://kaewf-87-81-233-13.run.pinggy-free.link (re-read from `~/workspace/nook/.live-url`).
Method: real UI-flow API paths only (the endpoints `public/market-assets/seller.js` itself calls).
No code changes, no push, no restarts, no direct DB writes.

## Verdict

**179/179 behaviors correct.** Raw log shows 176 PASS / 3 FAIL; all 3 FAILs were wrong
expectations in my own test script, each re-verified as correct behavior (see §5).
One new demo seller created through the full real flow and APPROVED, with 3 live products.
Publish gate proven twice (throwaway seller + main seller, before approval).

## 1. New demo seller (STAYS LIVE, per task)

- Store: **Loop2 Demo Store**, id/slug `loop2-demo-store`
- Owner email: `loop2-demo-seller@nook.demo`, password `Loop2-Demo-2026!` (do not print in full elsewhere)
- Type: marketplace, Individual, country Bangladesh, brand "Own brand", categories `["tech","home"]`,
  payout bKash 01712345678
- KYC: **approved** (5/5 docs uploaded, `under_review` on completion, admin approved; `GET /seller/kyc` → `approved`, `missing_kinds: []`)

### 3 live products (all status `active`, real uploaded images, image URLs 200)

| # | Product | ID | Price | Notes |
|---|---------|----|-------|-------|
| 1 | Loop2 Demo Cotton T-Shirt | `e4d4eef7-92b8-4cfd-8cb8-5f5e839c55b3` | ৳800 (orig ৳1000, discount 20%) | free shipping; image `/uploads/b950ab47-a708-4882-a465-e609beca70bf.png` |
| 2 | Loop2 Demo Running Shoes | `7f5596e8-489b-46fc-83cf-996976808542` | ৳2500, stock 30 | 3 variants: Size 40/Black +0/stock 10, Size 41/Black +100/10, Size 42/White +200/10; image `/uploads/6aee74e8-27e3-48a7-b985-34cc6a217044.png` |
| 3 | Loop2 Demo Ceramic Mug | `5fc492bb-982e-45b5-bd21-2cda89b61609` | ৳450, stock 100 | plain; image `/uploads/851c5094-8c6d-4e8f-87c5-23dd2d4d7aba.png` |

Verified for each: seller detail 200, public PDP 200 (name/price/discount/variants/stock correct),
`GET /products?q=Loop2%20Demo` finds all 3, newest feed (`?sort=newest&per_page=5`) contains all 3,
store page + `GET /stores/loop2-demo-store/products` contain all 3, seller list contains all 3 —
checked both on :3001 and through the live Pinggy URL (PDP, search, store products, image 200,
`commerce.html?view=seller-register` 200, homepage 200).

## 2. Publish gate — PROVEN (twice, before approval)

- Throwaway seller `loop2-gate-store` (pending): `POST /seller/products` with `status:"active"` → **403**
  `seller verification (KYC) is required before publishing products` (exact message, G01);
  `PATCH` draft→active → **403** same message (G04).
- Main seller before approval: same 403 on create-as-active (M02).
- Omitted `status` → created as `draft` 201 (G02, M03); explicit `status:"draft"` → 201 (G03).
  Gate probe drafts were deleted via the API (only cleanup done).
- Admin: `admin@nook.demo` login works (password per runbook `scripts/create-demo-sellers.sh` /
  `backend/src/seed.rs` `DEMO_ADMIN_PASSWORD`).

## 3. Throwaway gate seller (also fully exercised, stays as test artifact)

- `loop2-gate-store` / `loop2-gate-seller@nook.demo` — Business seller, Bank transfer payout
  (12-digit account), **no categories** (proves department/category enrollment is optional, B01),
  company + tax + rep fields stored. KYC path: pending → under_review → **rejected**
  (reason stored and visible to seller) → approve-while-rejected **409** → **resubmit** →
  under_review (reason cleared) → **approved**. Ends `approved`, no products.

## 4. Validation battery — PASS/FAIL table

Registration `POST /api/v1/seller/register` (each with a unique throwaway email/slug):

| ID | Case | Expected | Got | Result |
|----|------|----------|-----|--------|
| R01 | account name empty | 400 | 400 `account name is required` | PASS |
| R02 | account name key missing | 422 | 422 deserialization error | PASS* |
| R03 | email `notanemail` | 400 | 400 `account email is invalid` | PASS |
| R04 | email `a@b` | 400 | 400 | PASS |
| R05 | email with space | 400 | 400 | PASS |
| R06 | password `password123` | 400 | 400 `password is too common` | PASS |
| R07 | password `Password123` (case-insensitive denylist) | 400 | 400 | PASS |
| R08 | password 7 chars | 400 | 400 `at least 8 characters` | PASS |
| R09 | password empty | 400 | 400 | PASS |
| R10 | account phone 3rd digit 2 (`0123…`) | 400 | 400 `BD mobile number` | PASS |
| R11 | account phone 10 digits | 400 | 400 | PASS |
| R12 | account phone 12 digits | 400 | 400 | PASS |
| R13 | store_type `premium` | 400 | 400 | PASS |
| R14 | agreement_accepted false | 400 | 400 `must accept the Seller Terms` | PASS |
| R15 | store name 2 chars | 400 | 400 `3–40 characters` | PASS |
| R16 | store name 41 chars | 400 | 400 | PASS |
| R17 | store name empty | 400 | 400 | PASS |
| R18 | slug `Bad_Slug!` | 400 | 400 `lowercase letters, digits and hyphens only` | PASS |
| R19 | slug leading hyphen | 400 | 400 | PASS |
| R20 | slug double hyphen | 400 | 400 | PASS |
| R21 | slug empty → auto-slugify | 200 | 200 (store `loop2-test-21r2`) | PASS |
| R22 | store phone bad | 400 | 400 | PASS |
| R23 | payout `PayPal` | 400 | 400 `must be bKash, Nagad or Bank transfer` | PASS |
| R24 | payout method empty | 400 | 400 `payout method is required` | PASS |
| R25 | bKash account `12345` | 400 | 400 `must be a BD mobile number` | PASS |
| R26 | bank account 9 digits | 400 | 400 `10–17 digits` | PASS |
| R27 | bank account 18 digits | 400 | 400 | PASS |
| R29 | seller_type `Company` | 400 | 400 `Individual or Business` | PASS |
| R30 | brand_type `Premium` | 400 | 400 `Own brand / Other brands / Both` | PASS |
| R31 | categories 4 items | 400 | 400 `at most 3 categories` | PASS |
| R32 | categories `[""]` | 400 | 400 `non-empty id` | PASS |
| R33 | country 81 chars | 400 | 400 `at most 80 characters` | PASS |
| R34 | company_name 121 chars | 400 | 400 `at most 120` | PASS |
| R35 | tax_number 41 chars | 400 | 400 `at most 40` | PASS |
| R36 | payout account missing | 400 | 400 `payout account is required` | PASS |
| R37 | store_type key missing | 422 | 422 deserialization error | PASS |
| R38 | agreement key missing | 422 | 422 deserialization error | PASS |
| R39 | duplicate email, new slug | 409 | 409 neutral `an account with those details already exists` | PASS |
| R40 | duplicate slug, new email | 409 | 409 neutral (same message — no email/slug leak) | PASS |
| R41 | duplicate email uppercase (`LOOP2-DEMO-SELLER@…`) | 409 | 409 (normalised) | PASS |
| R42 | password `12345678` (denylist) | 400 | 400 `too common` | PASS |
| R44 | store name exactly 3 chars | 200 | 200 (store `loop2-test-44r2`) | PASS |
| — | missing department/categories | 200 | 200 (gate seller, no categories — optional) | PASS |

\* R02: my script expected 400; Axum returns **422** for a missing required JSON field — correct,
consistent with R37/R38.

Drafts `POST/GET /seller/register/draft`: step 0 → 400, step 6 → 400, bad email → 400,
non-object data → 400, valid save → 200, GET roundtrip → 200, GET no email → 400,
GET unknown email → 200 empty draft. **Password scrub proven**: draft saved with
`password`/`account_password`/`pwd` keys returns 200 and the stored draft contains no password
value (D05–D05d). (D01–D08 all PASS.)

KYC `POST /seller/kyc/documents` (multipart `kind` + `file`; kinds per migration 013:
`nid_front`, `nid_back`, `owner_photo`, `verification_video`, `trade_license` — all 5 required):

| ID | Case | Expected | Got | Result |
|----|------|----------|-----|--------|
| K01/K02 | no auth (GET /kyc, upload) | 401 | 401 | PASS |
| K03 | unknown kind `passport` | 400 | 400 `unknown KYC document kind 'passport'` | PASS |
| K04 | missing kind | 400 | 400 `kind is required` | PASS |
| K05 | missing file | 400 | 400 `missing multipart field "file"` | PASS |
| K06 | text file as nid_front | 400 | 400 `not a valid image (jpg, png or webp only)` — magic bytes | PASS |
| K07 | PNG bytes as verification_video | 400 | 400 `not a valid video (mp4 or webm only)` | PASS |
| K08 | image 8.6 MB (>5 MB) | 400 | 400 `image too large (max 5 MB)` | PASS |
| K16 | video 51 MB (>50 MB) | 400 | 400 `video too large (max 50 MB)` | PASS |
| K17 | empty file | 400 | 400 `uploaded file is empty` | PASS |
| K20 | field named `image` instead of `file` | 400 | 400 `missing multipart field "file"` | PASS |
| K09/K13 | valid PNG ×4 + real 2 s MP4 | 201 | 201, `is_demo: true` (server-side, @nook.demo) | PASS |
| K14 | complete set → status | under_review | `under_review`, `missing_kinds: []` | PASS |
| K15 | re-upload nid_front | 201 | 201, exactly 1 current nid_front (supersede) | PASS |
| K18 | owner fetches own doc file | 200 | 200 | PASS |
| K18b | superseded doc still servable | 200 | 200 (audit trail) | PASS |
| K19 | other seller fetches gate doc | 404 | 404 (no existence oracle) | PASS |

Admin review `POST /seller/admin/kyc/:store_id/review` (A01–A14 all PASS):
wrong admin password → 401; seller calling list/review → 403; unknown store → 404;
invalid decision → 400; reject without reason → 400; reject 501-char reason → 400;
reject with reason → 200 (`rejected`, reason stored + visible to seller);
approve-while-rejected → 409; resubmit → 200 `under_review`, reason cleared;
approve → 200 `approved`; double-approve → 409; resubmit-when-approved → 409;
list `?status=approved` contains store; `?status=bogus` → 400.

## 5. The 3 log "FAIL"s — all test-script expectation errors, re-verified

1. **R02** — expected 400, got 422. Correct: Axum 422 on missing required field (same as R37/R38).
2. **G05** — price-only PATCH on a draft with a price *increase* alone → 400
   `original price must be >= price`. By design (B4-15; `original` defaults to the old price at
   creation, merged validation forbids original < price). Re-tested: PATCH name-only → 200,
   PATCH price decrease → 200, PATCH price increase WITH `original` raised → 200; probe deleted.
   Draft stays editable. Low-severity UX note (see §6).
3. **J-pdp1d** — public PDP has **no `status` field at all** (public `ProductDetail` serializer;
   public endpoints only serve active products). Seller-side detail confirms
   `"status":"active"` for P1 (and seller list shows all 3 active). Visibility in search /
   newest feed / store page / PDP is itself the active proof.

## 6. Issues found

**None blocking. Two low-severity observations (no fix attempted — no code changes allowed):**

1. **(Low, UX) Price increase needs `original` bumped in the same PATCH.**
   `backend/src/routes/seller.rs` `update_product` (~line 2070–2080) + `backend/src/models/seller.rs`
   `validate_product` B4-15. A seller raising only the price gets 400 `original price must be >=
   price` because `original` was defaulted to the old price at creation. The frontend should send
   `original` alongside a price increase (or the backend could auto-raise `original` to the new
   price when it is below it — product decision, not a bug fix to make unasked).
2. **(Low, consistency) Missing-field errors are 422, validation errors are 400.**
   `POST /seller/register` with a missing required key returns 422 (Axum deserialization) while a
   present-but-invalid value returns 400. Consistent across endpoints; only matters if the frontend
   branches on 400 specifically for missing fields.

**Not an issue:** KYC has no "store certificate" kind separate from `trade_license` — per migration
013 the trade-license slot is the store-certificate slot for individuals (all 5 kinds tested).

## 7. Step navigation (frontend-only; code-verified, no browser in this subagent)

`public/market-assets/seller.js`: back intent (`:2184`) saves the draft and skips validation;
step guards block Next with invalid data — step 1 (`:2190`, email/phone/password≥8/match/country,
Business needs company+tax), step 2 (`:2207`, store type), step 3 (`:2212`, terms agreement),
step 4 (`:2218`, name 3–40, slug format/taken, city), step 5 (deep-link guard re-validates steps
1–4 + payout allow-list before the real `POST /seller/register`). A live-browser click-through
was not possible from this subagent — parent can arrange it if wanted.

## 8. Leftovers / cleanup

- **Kept live per task:** Loop2 Demo Store + 3 products; gate seller `loop2-gate-store`
  (approved, no products).
- **Deleted (only cleanup):** gate-probe draft products (G02/G03, M03, G05 re-test probe) via
  `DELETE /seller/products/:id` — all 200.
- **Throwaway validation accounts left in place** (no DB deletes allowed; all clearly named):
  `Loop2 Test 21` / `loop2-test-21`, `Loop2 Test 44` / `loop2-test-44`,
  `Loop2 Test 21r2` / `loop2-test-21r2`, `Loop2 Test 44r2` / `loop2-test-44r2`
  (R21/R44 success-boundary cases), plus `draft1@`/`draft2@loop2test.demo` draft rows.
- KYC placeholder files are labelled `LOOP2 DEMO — NOT A REAL DOCUMENT`, no personal data,
  no NID number; `is_demo: true` server-side. Product images are labelled demo renders.
- Raw evidence: `/tmp/loop2-seller-test/results.log` (176 PASS / 3 FAIL lines, annotated),
  drivers `driver1.sh` / `driver2.sh` / `driver3.sh`, generated files in
  `/tmp/loop2-seller-test/files/`. Copy of the log: `~/workspace/nook/scan/loop2-seller-test-results.log`.
