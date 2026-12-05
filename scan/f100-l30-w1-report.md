# Nook F100 Loop 30 — W1 Fix Report (only editor)

- **Worker:** W1 (fixer, ONLY editor this loop)
- **Date:** 2026-12-03 ~18:56–20:30 Dhaka
- **Queue:** (1) L29-W4-1 (P2) BN wholesale-cat regions in English, (2) L29-W4-2 (P3) BN rating figures in Latin digits, (3) L29-W4-3 (P3) BN search rail "★★★★ & up" + price "OK", (4) L29-W4-4 (P3) store feedback dead pills, (5) PWA install banner visible text in English (filed by Loop 29 W1).
- **Gates:** `npm run check` exit 0 (after every edit batch + after the SW bump); **0 page errors** in every probe batch (baseline, verify, verify2 sweeps, verify3, SW repro v1+v2). Test servers on `:3100` killed via spawn handle (port confirmed down after each); live `:3000`/`:3001` never restarted by this worker.
- **SW:** `nook-v33` → **`nook-v34`** (bump AFTER all edits; decisive repro below). Live URL re-read fresh (`https://rkcoq-87-81-226-52.run.pinggy-free.link`, unchanged this loop) serves v34, home 200.

## 1. L29-W4-1 (P2) — BN wholesale-cat pages render whole regions in English — FIXED

- **Before (real browser, local `:3000`, BN):** wholesale women/men — 2nd nav row 25/25 English, H1 "Women's Clothing" / "Men's Clothing", tabs "Recommended" / "Shop By Brand", subcategory tiles English. Dept-landing tiles English too.
- **Fix (`suite.js` wholesaleCategoryPage + `store-language.js` dict):**
  - Nav row `esc(rowLabel)` → `esc(local(rowLabel))`; H1 `esc(aeLabel)` → `esc(local(aeLabel))`; tabs → `local("Recommended")` / `local("Shop By Brand")` (keys already existed); tile row `esc(child)` → `esc(local(child))`; brands empty state → `local("No brands for this category yet.")` (new key); header search prefill `aeLabelFor(...)` → `local(aeLabelFor(...))` (same page, same defect — the search box showed English too). Crumb needed nothing (`crumb()` already routes through `local()`).
  - **Dict entries: 599 new keys.** 382 first pass (375 taxonomy subcategory names across the 25 wholesale depts — ZERO were keys before — + 4 missing AE labels: Jewelry & Accessories / Shoes / Bags & Luggage / Food & Grocery, values mirroring `departmentsBn`). Then the verify run caught what the static taxonomy misses: the live tiles include API-seeded subcategories (`GET /departments` merges into `departmentMap`), so a second pass added **217 more keys** from the live inventory (603 unique subcategory names across 47 departments). All 599 keys verified unique, zero collisions with existing keys, block parses.
- **After (real browser):**
  - Wholesale sweep, BN @1280, **all 25 pages: 0 Latin labels** in nav (25/25), H1, tabs, tiles. Women 34 tiles, men 31 tiles (24 taxonomy + live-API extras each). @390 same for women.
  - Dept-landing sweep, BN @1280, **all 47 departments: 0 Latin tiles**.
  - Tools brands tab (`?wtab=brands`, 0 brands): "এই বিভাগের জন্য এখনো কোনো ব্র্যান্ড নেই।"
  - EN byte-identical: EN nav/H1/tabs match baseline exactly; EN tile labels == raw live subcategory names 34/34 (women), so `local()` changed nothing in EN.

## 2. L29-W4-2 (P3) — BN rating figures in Latin digits — FIXED

- **Before (BN, STRAW PDP):** hist "4.5 / 5", "গড় 4.5", store card "4.7", "দোকানের রেটিং: 4.7 / ৫।", review-link figure "4.5", store info table "রেটিং: 4.7 / 5".
- **Fix (all `toFixed(1)` values through `bnDigits()` in BN; EN untouched):**
  - `suite.js:2002` hist strong + mean; `:1822` PDP store-card figure + "দোকানের রেটিং" line; `:639` `storeRatingText` (supplier cards); `:1597` PDP review-link figure (same defect, same page — caught while fixing); `:1854` listing-overview rating line **including the review count** (`${ovReviewCount}টি` was Latin "4টি" — missed by the baseline probe, caught in verify round 1).
  - `storefront.js:1795` Seller-info "Rating" row.
  - `discovery.js:761` `ratingLabel()` — the shared helper behind every product-card / listing / quick-view rating (all catalogue ratings are 0.0 today, so it renders "Not rated" in practice; fixed so a rated product can never leak Latin digits).
- **After (BN):** hist "৪.৫ / ৫", "গড় ৪.৫", store card "৪.৭", "দোকানের রেটিং: ৪.৭ / ৫।", review-link "৪.৫", overview "৪টি রিভিউ থেকে ৫-এর মধ্যে ৪.৫ রেটিং, ২৮টি বিক্রি হয়েছে।", store table "রেটিং: ৪.৭ / ৫". EN byte-identical on every compared string.
- **Caveat — `:639` is logic-verified, not render-verified:** the account followed tab renders `storeRatingText`, but the `GET /users/me/followed-stores` payload carries `rating: null` and **no `feedback` field** for every store (proven via API), so the tab always shows "Not rated yet" and the rating branch is unreachable through this endpoint today. The one-line change was verified with the real helpers in Node (BN "৪.৭ / ৫ · ২ জন ফলোয়ার", EN "4.7 / 5 · 2 followers") and is the identical `t()`/`bnDigits()` pattern browser-verified at the 5 sibling sites. Filed: the endpoint gap, not the frontend line.

## 3. L29-W4-3 (P3) — BN search filter rail "★★★★ & up" + price "OK" — FIXED

- **Before (BN):** "★★★★ & up", "OK". **Fix:** 2 new dict keys — `"up": "এর বেশি"`, `"OK": "ঠিক আছে"` (no code change; `discovery.js:661/:670` already call `label()`). **After (BN):** "★★★★ & এর বেশি", "ঠিক আছে". EN byte-identical ("★★★★ & up", "OK").

## 4. L29-W4-4 (P3) — store feedback dead pills — FIXED BY REMOVAL

- **Before (BN):** filter row showed disabled pills "ছবি (০)" / "দেশ" (EN "Photo (0)" / "Country") with a hover-only tooltip explaining the review API has no photo/country field (Phase 3) — invisible on touch, promising a filter that can never filter.
- **Judgment: remove, don't rebuild.** Making them real working filters needs review-API photo/country fields that do not exist — a backend change, out of frontend scope. A filter that can never filter is a false promise; rebuilding the pills as (e.g.) always-empty filters would be a lie of a different shape. **Fix (`storefront.js`):** the two `chip("photo"/"country", …, disabled)` lines deleted, with a code comment recording why so a later loop doesn't re-add them. The honest Phase-3 note in the empty state ("Review photos, reviewer country … need review-API fields that don't exist yet") stays.
- **After:** row shows 7 working pills only — All (6) / With text (6) / 5★ (4) / 4★ (2) / 3★ (0) / 2★ (0) / 1★ (0) in BN ("সব (৬)" / "লেখাসহ (৬)" / "৫★ (৪)" …), identical structure in EN. 0 page errors.

## 5. PWA install banner visible text (P3, filed by Loop 29 W1) — FIXED

- **Before (BN):** banner read "Install Nook Market / Add this site to your home screen… / Install / Dismiss" — only its aria-label was translated in Loop 29.
- **Fix (`pwa.js`, classic script, no imports):** visible strings now branch on the stored language, same `localStorage` pattern as the Loop 29 aria-label fix — title "নুক মার্কেট ইনস্টল করুন", note "দ্রুত ব্যবহারের জন্য এই সাইটটি আপনার হোম স্ক্রিনে যোগ করুন। কোনো অ্যাপ-স্টোর ডাউনলোড নয় — এটি আপনার ব্রাউজার থেকেই ইনস্টল হয়।", "ইনস্টল করুন" / "বন্ধ করুন".
- **After:** verified by dispatching `beforeinstallprompt` in a test browser (the banner only appears on that event): BN shows the full Bengali banner, EN byte-identical to before. 0 page errors.

## SW bump v33 → v34 — decisive repro (`l30w1-sw-repro2.cjs`, `l30-sw-repro2.json`)

- **Marker:** rendered H1 on a BN wholesale-women page, first paint (suite.js — stale-while-revalidate). OLD = "Women's Clothing", NEW = "নারীদের পোশাক". Old tree = current tree with ONLY the H1 reverted (`l30-sw-old/`, not staged, not a push candidate).
- **v1 repro was INVALID and is discarded:** it navigated straight to the wholesale page, but wholesale static pages do NOT load `pwa.js`, so no worker ever registered (caches `[]`, controlled `false` in every phase — no worker at all, not a staleness result). v2 installs the worker via the home page first (pwa.js registers on window load), then measures the marker page.
- **Phase A** (old tree + v33, fresh profile, worker installed): OLD. **Phase B** (new files on disk, sw still v33, same profile): **OLD — staleness reproduced on first paint**. **Phase C1/C2** (after bump to v34): NEW, NEW (v34 cache present in C2). 0 page errors throughout. `:3100` servers killed via spawn handle (port down).

## Probe notes (NOT site defects — diagnosed, stated honestly)

- The baseline store probe never reached the feedback tab (pills `[]` in baseline EN), so the EN pills "diff" in the report is a probe artifact, not a change — the verify run reaches it via `?tab=feedback` in both languages.
- `histStrong` "৪.� / ৫" in one console dump was a terminal rendering artifact; the JSON file holds "৪.৫ / ৫" (code points verified).
- The `followedBN` verify3 run found esc-test-buyer ALREADY following Demo Store; its click unfollowed, so that run verified the unfollow path. Follow state was restored via API afterwards (followed total 1, follow_count 2, as found).

## Files changed (7, staged in manifest `loop30_f100`, base_head `299a286d`)

- `public/market-assets/suite.js` (wholesale regions, header prefill, 6 rating sites)
- `public/market-assets/store-language.js` (+599 dict keys)
- `public/market-assets/storefront.js` (Rating row bnDigits, dead pills removed)
- `public/market-assets/discovery.js` (bnDigits import, ratingLabel)
- `public/market-assets/pwa.js` (banner visible text)
- `public/sw.js` (v33 → v34)
- `scan/f100-l30-w1-report.md` (this report)
- `loop25/26/27/28/29_f100` untouched (parsed values verified identical after staging); `base_head` unchanged at `299a286d`. No push — coordinator pushes.

## Evidence (`scan/render-diag/`)

- `l30w1-baseline.mjs` / `l30w1-baseline.json` — pre-fix defects, EN+BN (screenshots `l30w1-base-*.png`).
- `l30w1-verify.mjs` / `l30w1-verify.json` — post-fix round 1, EN+BN, 1280+390 (screenshots `l30w1-ws-women-bn-*.png`, `l30w1-pdp-bn-1280.png`, `l30w1-store-bn-1280.png`, `l30w1-pwa-bn-1280.png`).
- `l30w1-verify2.mjs` / `l30w1-verify2.json` — 25-page wholesale sweep + 47-page dept-landing sweep, BN (0 Latin leftovers either sweep) + EN controls.
- `l30w1-verify3.mjs` / `l30w1-verify3.json` — account followed tab, BN+EN follow/unfollow round-trip (screenshot `l30w1-followed-bn-1280.png`).
- `l30w1-sw-repro.cjs` (v1, invalid — no worker) + `l30w1-sw-repro2.cjs` / `l30-sw-repro2.json` (decisive: A OLD / B OLD / C1 NEW / C2 NEW) + `l30-sw-old/` + `l30-sw-prof/`.
- `l30w1-dict-block.txt` / `l30w1-dict-block2.txt` + `l30w1-gen-dict2.py` / `l30w1-insert-dict.py` / `l30w1-insert-dict2.py` / `l30w1-stage-manifest.py` + `l30w1-subs-missing.json` / `l30w1-subs-live-missing.json` — dict construction + staging scripts.
- `l30w1-orig/` — pre-loop backups of the 6 edited files + pre-stage manifest copy (reference only, not staged).

## Notes / open items (for coordinator)

- **Residue: zero (net).** No Q&A/reviews/orders posted, no accounts left behind, no coupons touched. One follow/unfollow round-trip on esc-test-buyer + one API follow/unfollow pair; final state restored to as-found (esc-test-buyer follows Demo Store, follow_count 2).
- **Filed for a follow-up loop (P3):** `seller.js:2006` ("Store rating: N.N ★") and `:2336` ("(N.N) / 5" in the Product facts) still show Latin rating digits on seller surfaces in BN — same defect class as L29-W4-2, different surface, not in this loop's queue and not browser-verified here.
- **Filed (pre-existing inconsistency, not a defect I introduced):** the mega-menu renders men's BN label via `departmentLabel()` ("পুরুষদের ফ্যাশন") while the wholesale nav now renders the dict value via `local()` ("পুরুষদের পোশাক"). Both are established translations; unifying them is a naming decision, not a fix.
- **Filed (backend/data):** `GET /users/me/followed-stores` never supplies a rating or feedback, so `storeRatingText`'s rating branch can never render on the followed tab (see §2 caveat).
- **Watch (not filed):** `l30-sw-old/` (41 MB) and `l30-sw-prof/` remain under `scan/render-diag/` as repro scaffolding (same as Loop 29's `l29-sw-old/`).
