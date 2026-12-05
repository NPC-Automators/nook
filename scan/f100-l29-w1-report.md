# Nook F100 Loop 29 — W1 Fix Report (only editor)

- **Worker:** W1 (fixer, ONLY editor this loop)
- **Date:** 2026-12-03 ~18:21–19:15 Dhaka
- **Queue:** (1) TOP P1 `GET //` crash, (2) L28-W4-1 BN PDP review strings, (3) L28-W4-2 BN "Reporting:" prefix, (4) ~54 remaining hardcoded-English `aria-label`s.
- **Gates:** `npm run check` exit 0 (after every edit batch + after the SW bump); **0 page errors** in every probe batch (verify ×3, aria-verify, aria-followup, SW repro A/B/C1/C2). Test servers on `:3100` killed by PID (port confirmed down after each); live `:3000`/`:3001` never fired at with malformed requests and never restarted by this worker.
- **SW:** `nook-v32` → **`nook-v33`** (bump AFTER all edits; decisive repro below). Live URL re-read fresh (`https://oltmi-2a04-4e41-c-23b0--380b-a3b0.run.pinggy-free.link`, unchanged this loop) serves v33, home 200.

## 1. TOP (P1) — a single `GET //` killed the frontend — FIXED

- **Before (reproduced pre-fix on a scratch `:3100` instance):** `GET //` → `ECONNRESET`, process dead; log shows `TypeError: Invalid URL` (`input: '//'`, `server.mjs:266`). Root: `new URL(request.url, ...)` and `decodeURIComponent(url.pathname)` sat OUTSIDE the handler's `try` block, so the throw was uncaught and killed `node server.mjs`.
- **Fix (`server.mjs:265-285`):** parse + decode up front inside their own `try/catch`; on failure answer `400 "Bad request"` and return. No other behaviour changed.
- **After (same `:3100` instance, post-fix, all in one run, server alive throughout):**

  | request | before | after |
  |---|---|---|
  | `GET //` | crash (ECONNRESET, process dead) | **400** |
  | `GET /%`, `/%2`, `/%zz` | `URIError` crash (same unguarded decode) | **400** |
  | `GET /..`, `/??` | — (URL normalises to `/`) | **200** home |
  | `GET //evil.com` | — (pathname `/`) | **200** home, no redirect |
  | `GET /api//` | — | **404** from backend proxy |
  | `GET /products` | — | **404** page |
  | `GET /` after all of the above | dead | **200**, process alive (PID confirmed) |

- Test server killed by PID after; `:3100` confirmed down, local `:3000` 200 throughout. The malformed requests were NEVER fired at live `:3000`.

## 2. L28-W4-1 — BN PDP Reviews tab English strings — FIXED

- **Before (BN):** `Helpful (0)`, `✓ Verified purchase`, `Edit` (owner), stars `aria-label="5 out of 5 stars"`, `…` menu `aria-label="More actions for this review"`.
- **Fix (`suite.js:2129` review template + 3 new dict keys):** `Helpful` → `t("Helpful", "সহায়ক")` with `displayNumber()` count; `✓ ${local("Verified purchase")}` (key existed); `Edit` → `local("Edit")` (key existed); stars aria → `t()` with `bnDigits`; menu aria → `local("More actions for this review")`. Latent strings in the same template fixed too: `Variant:` → `local("Variant")` (key existed), `Read more`/`Show less` → `local()` + new keys (`আরও পড়ুন` / `কম দেখান`). No review currently exceeds 220 chars (max 130) and none has a variant — code-verified only, same `local()`/`t()` calls as the browser-verified siblings.
- **After (real browser, local `:3000`):**
  - STRAW PDP (`010f6e21-…`, 4 reviews) BN @1280 + @390: `সহায়ক (০)`, `✓ যাচাইকৃত কেনাকাটা`, stars aria `৫ এর মধ্যে ৫ তারকা`, menu aria `এই রিভিউয়ের জন্য আরও পদক্ষেপ`. EN @1280: `Helpful (0)`, `✓ Verified purchase`, `5 out of 5 stars`, `More actions for this review` — byte-identical.
  - Black Bow PDP (`1597f9bb-…`) as review owner (esc-test-buyer) BN @1280: own review shows `সম্পাদনা করুন`; EN: `Edit`. Same stars/menu aria as above, both languages.

## 3. L28-W4-2 — BN report dialog "Reporting:" prefix — FIXED

- **Before (BN):** dialog body started `Reporting: Red Strawberry Stud Earrings – Cute Fruit`; the rest was already Bengali.
- **Fix (`suite.js:3975` `openReportModal`):** `` `${t("Reporting:", "রিপোর্ট করা হচ্ছে:")} ${esc(entry.name)}` `` (product name stays English by design).
- **After:** BN dialog reads `রিপোর্ট করা হচ্ছে: Red Strawberry Stud Earrings – Cute Fruit`; EN still `Reporting: Red Strawberry Stud Earrings – Cute Fruit`. Rest of dialog unchanged both languages.

## 4. Aria-label sweep — 139 sites translated, 0 remaining hardcoded

- **Census (before):** 176 `aria-label` sites across JS + static HTML; 25 already translated; the rest counted as hardcoded by a naive regex — but that count included already-translated `label()`/`storeLabel()` sites and data interpolations. True breakdown after classification: **139 fixed this loop, 0 left hardcoded.**
- **Fixed, by surface (all via `local()`/`t()` + dict, EN byte-identical by construction):**
  - `suite.js` 53 sites (gallery/video/variants, prev/next items, choose/show image, buy, loading ×3, store info, qty ×6, rating breakdown, photo reviews, review pages, sort results, subcategories, shop-by-brand, dept pages, wholesale cats, scroll ×2, search-by-image, top stores, sourcing type, returns illustration, demo payment methods, share ×3, close preview/similar, sort similar, product/wishlist URL, remove link, affiliate illustration, add-to-cart, product-image ×2, PDP rating stars, show image, select product) + the review-template stars/menu aria from §2.
  - `market.js` 16 sites (save/add-to-cart with product name, view, prev/next rail pill, deal coupons/categories, prev/next deals + bundle deals, decrease/increase with display name, qty ×2).
  - `storefront.js` 14 sites (Nook Market home, store sections, prev/next coupons, prev/next recently viewed, sort store products ×2, Big Sale, store credibility, review pages, store pages, seller information, shared coupon).
  - `seller.js` 4 sites (Seller Center navigation/search, select product, select order).
  - `help.js` 4 sites (breadcrumb, categories, Eva automated help, rate N out of 5) + `bnDigits` added to its import.
  - Static HTML 22 sites via a **new `data-i18n-aria` mechanism** (`applyStaticLabels` in `store-language.js` now also sets `aria-label` from `label()` for `[data-i18n-aria]`): `index.html` 21 (Big Sale, Shop featured departments, Product filters, Purchase modes, Result pages, footer navs ×6, dialog Close ×4, Quick actions, Share-this-page ×3, Top deals, Dismiss) + `commerce.html` 1 (dialog Close) + **25 wholesale pages** (`public/w/*.html`, dialog Close each).
  - `pwa.js` 1 site (install-banner `aria-label`; classic script, no module imports — reads the stored language directly).
  - **New dict keys: 69** (3 review + 66 sweep).
- **The real catch — `markSaved()` runtime overwrite (`market.js:1316`):** the home "Save X" buttons stayed English in BN *after* the template fix, because `markSaved()` rewrites every `[data-save]` button's `aria-label` at runtime with hardcoded `(active ? "Remove from saved: " : "Save ") + item.name`. Fixed with `t()` both branches. Verified: 18/18 save buttons BN read `{name} পছন্দের তালিকায় রাখুন` (0 English `Save ` prefix); save → `{name} সংরক্ষণ থেকে সরান` (aria-pressed true) → unsave → back, 0 still pressed (net zero).
- **Left deliberately (0 hardcoded English remains):** 2 brand-name interpolations (`aria-label="${esc(b)}"`, suite.js:2439/2481 — brand data, correctly English); 40 `label()`/`storeLabel()` sites the naive regex miscounted (already translated); 3 regex false positives (`market.js:632` param name, `:635/:636` selector strings — values set via `local()` by `railLabel`).
- **Browser proof (12 page loads, EN+BN, 1280+390, 0 page errors):** home BN 158 aria-labels, PDP BN 73, search BN 37, deals BN 140, store BN 29, seller BN 23, help BN 14, cart BN 44, home BN 390 150, PDP BN 390 64 — every remaining Latin-letter value is a product/brand/order name (data) inside a translated wrapper (e.g. `{name} কার্টে যোগ করুন`, `পণ্যের ছবি ১ / ২ — {name}`), or `৳` in `Under ৳500`. EN controls: 0 Bengali chars in PDP EN; home EN's only Bengali-range chars are the `৳` in `Under ৳500` (currency, not a leak). Static-HTML spot checks BN: dialog Close `বন্ধ করুন`, rail `দ্রুত অ্যাকশন`, share `এই পাতাটি ফেসবুকে শেয়ার করুন`, left-ad `সেরা অফার`, wholesale dialog Close `বন্ধ করুন`.
- **Code-verified only (no browser trigger exists):** `Loading` / `Loading product` / `Loading search` aria-labels (skeletons, only present mid-load) — same `local()` calls as verified siblings; `Rate N out of 5` (Eva rating widget, needs the rate UI open); PWA banner label (needs `beforeinstallprompt`).

## SW bump v32 → v33 — decisive repro (`f100-l29-sw-repro.cjs`, `l29-sw-repro.json`)

- **Marker:** rendered `.sort-toolbar` aria-label on a BN search page, first paint (suite.js — stale-while-revalidate). OLD = `Sort results`, NEW = `ফলাফল সাজান`. Old tree = current tree with ONLY the marker reverted (`l29-sw-old/`, not staged, not a push candidate).
- **Phase A** (old tree + v32, fresh profile): OLD. **Phase B** (new files on disk, sw still v32, same profile): **OLD — staleness reproduced on first paint**. **Phase C1/C2** (after bump to v33): NEW, NEW (v33 cache present in C2). 0 page errors throughout. `:3100` servers killed via spawn handle (port down).

## Probe artifacts (NOT site defects — diagnosed, stated honestly)

- The reviews-verify script read **0 reviews** on STRAW @1280 in two runs (once EN, once BN — it flipped between runs). Diagnosis (`l29w1-straw-diag`): the tab click used a fuzzy first-match over `[data-do='product-tab']` and there are TWO `data-value="reviews"` buttons; plus the reviews list renders async (fetch + eligibility re-render) behind a fixed 1500 ms wait. With the precise `#product-tabs [data-value='reviews']` selector + poll-up-to-8s, STRAW reads **4 reviews in both languages, every run**. The final `l29w1-verify.json` (re-run with the fixed probe) is the clean record.

## Files changed (37, staged in manifest `loop29_f100`, base_head `299a286d`)

- `server.mjs` (crash guard)
- `public/market-assets/{suite,store-language,market,storefront,seller,help,pwa}.js` (review template, report prefix, aria sweep incl. `markSaved()`, `data-i18n-aria` support, 69 dict keys)
- `public/{index,commerce}.html` + `public/w/wholesale-*.html` (25 files, `data-i18n-aria`)
- `public/sw.js` (v32 → v33)
- `scan/f100-l29-w1-report.md` (this report)
- `loop25/26/27/28_f100` untouched (hash-verified identical after staging); `base_head` unchanged at `299a286d`. No push — coordinator pushes.

## Evidence (`scan/render-diag/`)

- `l29w1-aria-census.mjs` / `l29w1-aria-census.json` — 176-site census, before + after.
- `l29w1-verify.mjs` / `l29w1-verify.json` — review template + report dialog, EN+BN, 1280+390 (final clean run; screenshots `l29w1-straw-reviews-*.png`, `l29w1-blackbow-reviews-bn-1280.png`, `l29w1-report-bn-1280.png`).
- `l29w1-verify-en-retry.mjs` / `.json`, `l29w1-verify-bn-retry.mjs` / `.json`, `l29w1-straw-diag.mjs` / `.json` — 0-review probe diagnosis.
- `l29w1-aria-sweep.py` — the sweep edits (exact-count assertions, temp-file-then-move).
- `l29w1-aria-verify.mjs` / `.json` — 12-page aria dump, EN+BN.
- `l29w1-aria-followup.mjs` / `.json` — `markSaved()` fix + save round-trip + wholesale dialog.
- `f100-l29-sw-repro.cjs` + `l29-sw-repro.json`, `l29-sw-phase*.png`, `l29-sw-old/` (repro scaffolding only) + `l29-sw-prof/`.
- `l29w1-orig/` — pre-loop backups of the 10 edited files (reference only, not staged).

## Notes / open items (for coordinator)

- **Residue: zero.** The only state-changing actions were the feature's own actions, all restored: one wishlist save + unsave round-trip on Spykar (esc-test-buyer, net zero, 0 still pressed). No Q&A/reviews/orders posted, no accounts left behind, no coupons touched.
- **Filed for a follow-up loop (P3):** the PWA install banner's *visible* text is still hardcoded English in BN (`Install Nook Market` / `Add this site to your home screen…` / `Install` / `Dismiss` buttons, `pwa.js:76-81`) — only its `aria-label` was fixed here. It only appears when the browser fires `beforeinstallprompt`, so it was never seen in probes; needs the same treatment as the aria-label (or a dict-backed render).
- **Watch (not filed):** reviews-tab async render timing — the fixed-wait probe pattern is fragile for the reviews tab; future probes should poll for `.review` (as the fixed `l29w1-verify.mjs` now does). PDP first-content / search first-card timing was not re-measured this loop (out of queue scope).
