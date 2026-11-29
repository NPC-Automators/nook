# Nook Seller-KYC §7.5 — Live Run Report

Date: 2026-11-29 (run 14:46–15:05 UTC / 20:46–21:05 Dhaka). Runner: subagent (live sequence).
Contract: `scan/seller-kyc-contract.md` (§6.5, §6.6, §7.0, §7.5).
Test DB: fresh `/tmp/nook-kyc-live/test.db` (taxonomy only, never `--catalog`).
Backend: `http://127.0.0.1:3001` (from scratch cwd `/tmp/nook-kyc-live`, `NOOK_DEV=1`).
Frontend: `http://127.0.0.1:3000` (`node server.mjs`).
**Nothing was pushed. Real `backend/nook.db` untouched** — sha256
`cef8eaf31359b6ca54e7370819ff21c9d10b75adc38d379dfab77b044a878d96`, mtime
2026-11-28 17:34:00, size 438272 — identical before and after.

**Overall: PASS.** Every §7.5 step verified live. No production code was
changed during this run — the only two initial failures were test-harness
artifacts (see §5), fixed without touching backend/frontend code.

## 1. Setup — PASS

- Fresh dir `/tmp/nook-kyc-live/`, DB `test.db`.
- Taxonomy seed: `DATABASE_URL=sqlite:///tmp/nook-kyc-live/test.db?mode=rwc
  NOOK_DEV=1 cargo run --bin seed -- seed-taxonomy.json` → 302 categories
  (re-run inserts 0). Note: the first attempt used the wrong relative path
  (`backend/seed-taxonomy.json` from inside `backend/`, file not found);
  the `--create-demo-admin` run had already seeded taxonomy, and a correct
  re-run confirmed 0 new rows. No consequence.
- Demo admin created once: `--create-demo-admin` → `demo_admin=1`
  (`admin@nook.demo` / `Demo-Admin-2026!`, the single documented exception).
- KYC tables present: `seller_kyc`, `seller_kyc_documents`.
- Backend `/health` → 200; frontend `/` and `/commerce.html` → 200.
- UI spot checks via curl (no live browser available — verified via served
  files + HTTP only): `seller.js` served 200 and contains "Verification
  (KYC)" step 6 + verification tab/banner strings; `api.js` served 200 with
  `uploadKycDocument` / `getKyc` / `resubmitKyc`; `auth.js` served 200 with
  both new demo-seller logins.

## 2. §6.5 runbook (`scripts/create-demo-sellers.sh`) — PASS, exit 0

All three demo sellers created through real `POST /register` → login →
KYC uploads → admin review only:

| Seller | Store | KYC | Docs |
|---|---|---|---|
| demo-seller@nook.demo | Demo Store / `demo-store` | **approved** | 5, `is_demo=1` |
| demo-direct-seller@nook.demo | Demo Direct Store / `demo-direct-store` | **pending** (incomplete) | 2 at runbook end (`nid_front`, `owner_photo`); missing `nid_back`, `trade_license`, `verification_video` |
| demo-business-seller@nook.demo | Demo Business Store / `demo-business-store` | **rejected** with demo reason ("Demo rejection — the trade license photo was unreadable…") | 5, `is_demo=1` |

- Resubmit loop proven on seller #3: re-upload `trade_license` → resubmit →
  `under_review`, reason cleared → admin reject again → final state REJECTED.
- Runbook's own verification: each seller's file serves 200 (owner) /
  404 (other seller) / 404 (public `/uploads`).
- `GET /store` for Demo Store returns the 011 profile fields actually saved
  (country Bangladesh, seller_type Individual, brand_type "Own brand",
  categories `["women"]`) plus `kyc: {status: "approved", …}` — the §1.2
  payload-drop bug is fixed.

## 3. §6.6 importer (`scripts/populate-demo-catalog.sh`) — PASS, exit 0

Command: `STATE_FILE=/tmp/nook-kyc-live/import-state.json
LOG_FILE=/tmp/nook-kyc-live/import.log
NOOK_DB_PATH=/tmp/nook-kyc-live/test.db bash scripts/populate-demo-catalog.sh
http://127.0.0.1:3001`. All 15 batches verified live before the next batch
(PDP + storefront + search + image HTTP 200 + DB rows on a read-only copy).

- **Summary: created 725, skipped 0, failed 0, active 725, draft 0,
  remote 454, uploaded 977, missing 0, failed_images 0.** State file: 725 entries.
- Missing-assets report `/tmp/nook-kyc-live/import.missing-assets.txt`: **0 lines**.
  (All 977 local image files were present in the repo at import time; the
  parallel image-batch work had landed them. Contrast with the earlier
  expectation of ~180 missing — the importer itself is the evidence here.)
- **Idempotency proven:** second run (same state file, fresh log
  `import-rerun.log`) → **created 0, skipped 725, failed 0, exit 0**.
- No direct DB writes in either script (verified by grep): the runbook has
  zero code-level DB access (its 3 "sqlite" hits are `DATABASE_URL` in
  comments); the importer's only sqlite use is `mode=ro` reads on a backup
  copy for batch verification, per contract.

## 4. Targeted gate proofs (`/tmp/nook-kyc-live/gate-proofs.sh`) — PASS (28/28 after 2 harness fixes, §5)

- Pending create-as-active → **403** with exact message
  `seller verification (KYC) is required before publishing products`.
- Pending create-as-draft → 201; rejected create-as-active → 403 exact message.
- Bulk (1 draft + 1 active, pending) → HTTP 200, 1 created, 1 in `failed[]`
  with the exact message.
- PATCH draft→active (pending) → 403 exact message; price-only PATCH on a
  draft (pending) → 200, price actually updated to 1099.
- Drafts created as sellers #2/#3: 4 drafts for Demo Direct Store
  (`Gate Pending Draft A`, `Gate Bulk Draft`, `Gate Direct Draft B/C`),
  2 drafts for Demo Business Store (`Gate Business Draft A/B`). Drafts
  absent from storefront and search (verified).
- After approval (seller #1, already approved): create-as-active → 201;
  PDP renders it, search returns it, storefront lists it (page 2 —
  storefront `per_page` clamps to 100; see §5).
- KYC negatives: wrong file type (`.txt`) → 400; oversized image
  (6,753,749-byte PNG) → 400 `image too large (max 5 MB)`; unauthenticated
  `GET /kyc` and `POST /kyc/documents` → 401; other seller's file serve →
  404; owner → 200; admin → 200; direct `/uploads/kyc/…` guess → 404;
  seller calling `GET /admin/kyc` → 403; admin list → 200 with all 3 stores.
- **Deliberate deviation, recorded:** seller #3 was NOT approved for the
  "after approval" proof — approving it would destroy the demo REJECTED
  target state (review endpoints cannot move approved → rejected). The
  post-approval proof used seller #1 (already approved); the #3 resubmit
  loop was already proven by the runbook (§2).

## 5. Failed-and-fixed (no production code changed)

1. **Gate-proof "storefront missing live product" (harness bug).** The
   script grepped only page 1 of `/api/v1/stores/demo-store/products`.
   The endpoint clamps `per_page` to 100 (726 products, 8 pages). Re-check:
   live product `25f0d32e-5bd8-411f-a0a3-fc4b1b4d82b3` is on storefront
   page 2. **PASS on re-check; no code change.**
2. **Gate-proof "oversized image → 201" (harness bug).** My first generated
   PNG was only 874,143 bytes (sparse pixels compress well) — under the
   5 MB cap, so 201 was correct. Regenerated a true 6,753,749-byte PNG
   (full noise, `compress_level=0`) → **400 `image too large (max 5 MB)`.
   PASS on retry; no code change.** Side effect: the 874 KB file was a
   valid `nid_back` upload for seller #2, so it now has 3 current docs
   (still pending/incomplete — missing `trade_license`,
   `verification_video`). Harmless; noted here.
3. **`cargo test` first run: 114 passed / 65 failed (environment, not code).**
   Failure cause: `database or disk is full` (SQLite code 13) — `/tmp` is a
   512 MB tmpfs at 100%, filled by ~638 stale `nook-*-test-*` temp dirs
   (~285 MB, left by earlier test runs) plus this run's uploads. Fix:
   deleted the stale test temp dirs (`rm -rf /tmp/nook-*-test-*`, /tmp back
   to 42% used), re-ran with `--test-threads=4`. **Re-run: 179 lib + 1 bin
   pass, 0 failed.** The live backend stayed healthy throughout (`/health`
   200 during the incident). Lesson for future runs: clean `/tmp` test dirs
   before `cargo test`, or point `TMPDIR` at disk-backed storage.

## 6. Full verification at the end — PASS

- `npm run check` → **exit 0**.
- `cargo test` → **179 lib + 1 bin pass, 0 failed** (after the /tmp fix, §5.3).
- Importer log summary: see §3 (725 created / 0 failed / 977 uploaded / 0 missing).
- DB counts on a read-only copy (`/tmp/nook-kyc-live/final.db`):
  - products 732 = demo-store 726 active (725 catalog + 1 gate-proof live)
    + demo-direct-store 4 draft + demo-business-store 2 draft.
  - product_images 1438 (demo-store 1432 = 1431 catalog + 1 gate-proof),
    product_variants 2075 (demo-store 2069 = 2068 catalog + 1),
    product_attributes 1744 (demo-store 1738 = 1737 catalog + 1).
  - users 4 (3 sellers + admin), stores 3, categories 302.
  - KYC: demo-store approved / 5 docs; demo-direct-store pending / 3 docs;
    demo-business-store rejected + reason / 5 docs. Documents total 14
    (1 superseded, all 14 `is_demo=1`).
  - Negative proof: all 725 state-file entries map to products with
    matching importer `OK` log lines (5 random samples checked explicitly);
    every demo-store product `created_at` falls inside this run's window
    (2026-11-29 14:46:40–14:50:42 UTC). No product bypassed the workflow.
- Missing-assets count: **0**.
- Servers killed afterwards; both ports confirmed closed; real
  `backend/nook.db` hash/mtime unchanged (see header).

## 7. Files for the push (parent to verify — see caveat)

No code was modified by this run (verification only). The KYC work itself
is the contract §8 set, all present in `~/workspace/nook`:

- `backend/migrations/013_seller_kyc.sql` (new)
- `backend/src/uploads.rs` (`video_extension_from_bytes()` + tests)
- `backend/src/models/seller.rs` (KYC types, `StoreView.kyc`, extended `UpdateStoreRequest`)
- `backend/src/routes/seller.rs` (KYC handlers, admin review, publish gate)
- `backend/src/seed.rs`, `backend/src/bin/seed.rs` (retired `seed_demo_seller`, `--create-demo-admin`)
- `scripts/create-demo-sellers.sh` (new), `scripts/populate-demo-catalog.sh` (new)
- `backend/BACKEND.md` (demo accounts + runbook + importer; `--catalog` test-fixture-only)
- `public/market-assets/seller.js` (step-6 KYC, payload fix, banner + verification tab)
- `public/market-assets/api.js` (KYC helpers), `public/market-assets/auth.js` (2 demo logins)
- `scan/seller-kyc-contract.md` (untouched by this run), this report
  `scan/kyc-live-run-2026-11-29.md` (new)

**Caveat — exact diff vs remote head could NOT be produced here:** there
is no `.git` directory anywhere under `~/workspace/nook` (pushes go via
the Muse snapshot-sync file; latest recorded entry is commit
`814e6ad114b0074d2a1613cc9100bebf8bbc91b6`, the catalog commit). A true
`git diff` vs remote head is therefore impossible from this VM; the list
above is the contract §8 file set, not a measured diff. The parent should
diff via the snapshot sync / GitHub before pushing. Do NOT include the
in-progress image-upload batches in this push decision — separate work.
Artifacts of this run (kept in `/tmp/nook-kyc-live/`, not in the repo):
`test.db`, `import-state.json`, `import.log`, `import-rerun.log`,
`gate-proofs.sh`, `backend.log`, `frontend.log`, `final.db`.
