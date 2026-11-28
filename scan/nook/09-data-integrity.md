# Slice 09 — Data Integrity (Nook Market deep scan)

- **Worker:** 09 (data integrity) · **Date:** 2026-11-28
- **Scope (owned files only):** `public/market-assets/catalog.js`,
  `public/market-assets/data/extra-products.js`,
  `public/market-assets/data/extra-reviews.js`
  (extra-reviews.js needed no edits — see below.)
- **Method:** programmatic validation, not eyeballing. Throwaway checker
  `/tmp/nook-data-check.mjs` (imports the real modules, so it validates the
  merged catalogue exactly as the site builds it) + a link sweep
  `/tmp/nook-curl.mjs` (271 URLs via `fetch` against the live server).
  Server was never stopped, killed or restarted; no git push; no products
  deleted; no files outside the three owned files edited.
- **Counts:** 195 products (91 base in `catalog.js` + 104 extra),
  46 departments, 195 own-review entries in `suite-data.js`
  (91 base + 104 extra), 124 own-Q&A entries, 200 image files.

## Verdict

Core data is clean: **0 duplicate ids, 0 duplicate names, 0 invalid
subcategories, 0 discount-math errors, 0 missing images, 0 orphan
review/Q&A keys, 0 out-of-range ratings, 0 bad sold/stock values.**
The real damage was concentrated in three places: coupon codes colliding
(checkout paid the wrong discount on 14 products), sellers attributed to
the wrong store on 34 products, and the base catalogue missing the
`reviews` field entirely. All fixed below.

## Found — 363 issues (initial validator run)

| # | Issue | Sev | Count | File / location |
|---|-------|-----|-------|-----------------|
| 1 | `reviews` field missing on all 91 base products (`undefined`) | major | 91 | `catalog.js`, every base product block |
| 2 | Same coupon code `XTRA10` reused on 15 extra products with a different flat `off` each (off = 10% of that product's price, ৳50–৳7103). `suite.js` `allCoupons()` is keyed by code, so only the last product's off applied at checkout while every PDP advertised its own off — 14 products paid the wrong discount | major | 14 | `catalog.js` `normalizeExtra()` + `extra-products.js` coupon lines |
| 3 | Seller does not own the product's category (e.g. automotive part sold by Urban Thread Co. "Fashion & footwear", baby item sold by Common Goods Studio "Tech & home"). `storeFor()` attributes by seller id, so the PDP/store page showed the wrong store | major | 34 | `extra-products.js`, `seller:` lines (full list in Fixed table) |
| 4 | `created` date in the future (Dec 2026, today is 2026-11-28) | major | 9 | `extra-products.js`: x1000, x1003, x1019, x1021, x1054, x1056, x1058, x1063, f12967 |
| 5 | Base coupons lack `min` (`{code, off}` only; suite.js tolerates it via `?? 0` / `\|\| 0`, so no user-visible bug — shape inconsistency only) | major* | 10 | `catalog.js`: SLEEP100, SHINE150, NOTE500, KETTLE200, DRILL500, BLOCKS300, STREAM300, GAME300, GIFT200, DRESS500 |
| 6 | Product name filed under a wrong subcategory: "Puma Men Pack of 3 Socks" under accessories / Hair Accessories | major | 1 | `extra-products.js:32` (f29114) |
| 7 | `reviews` total exceeds `sold` (impossible): f34036, 204 reviews vs 86 sold | minor | 1 | `extra-products.js:407` (f34036) |
| 8 | `product.reviews` total (extra products, 9–237) vs only 2–3 sample reviews actually rendered; PDP labels them "sample reviews", so the display is honest but the totals are never shown anywhere | design | 195 | all products; `reviewsFor()` in `suite-data.js:1635` |
| 9 | `image: "placeholder"` provenance flag on 7 products (p1001–p1007) — the files exist but are square 500×500 placeholder art, unlike real photos (384×512 etc.). Flag is truthful; the gap is the art itself | minor | 7 | `extra-products.js`, p1001–p1007 |
| — | `coupon.min` (1000) > single-item price (500) on x1020 — **false positive, not a bug**: `couponDiscountFor()` (`suite.js:191`) treats `min` as a *cart-subtotal* threshold (`sub < (c.min \|\| 0)`), so the coupon correctly applies once the cart reaches ৳1000 | — | 1 | — |

\* Issue 5 was filed major by the checker but is behaviour-neutral; fixed
anyway for shape uniformity.

**Zero-issue checks (verified, nothing to fix):** duplicate ids (0),
duplicate names (0), invalid category (0), invalid `sub` vs taxonomy (0 —
all 46 departments' children checked), discount % vs price/original math
(0 mismatches; `discount: 0` ⇔ `price == original` holds everywhere),
rating outside 0–5 (0), non-integer/negative sold/stock (0), invalid
`created` format (0 besides the 9 future dates), missing brand (0),
coupon `off` ≥ price / bad code format / `off` ≠ price×percent (0),
bundle qty/unit errors (0), missing product image (0 — all 195
`<id>.webp` exist; 200 files, 0 orphans; the 5 `-deal` variants exist for
every campaign id that needs one: f9204, s75, f17429, f47359),
orphan review keys (0), orphan Q&A keys (0), review stars outside 1–5
(0), review rating vs shown-review mean differing by >1.0 (0),
products with no own reviews (0), products with zero `questionsFor()` (0
— all 46 departments have fallback Q&A), sitemap department URLs vs
taxonomy (46/46 both directions, exact match).

## Fixed — 252 issues

| Fix | Count | Where / how |
|-----|-------|-------------|
| Added `"reviews": N` to all 91 base products, N = count of that product's own sample reviews in `suite-data.js` `productReviews` (1–3). This is the only verifiable number available — no totals invented. Now `product.reviews` == displayed sample count for every base product | 91 | `catalog.js`, after each base `"rating":` line (e.g. line 75, 101, 127 … 2508) |
| XTRA10 collision: `normalizeExtra()` now suffixes extra coupon codes with the product id (`XTRA10` → `XTRA10-X1020`, etc.). 25 distinct coupon codes now (was 11); runtime check replicating `suite.js` `allCoupons()` confirms all 15 XTRA10 variants have distinct `off` values and **0** products lose their discount in the map round-trip (was 14) | 14 | `catalog.js:31–41` (comment explains the collision + the suite.js alternative) |
| Seller reassigned to the store that owns the product's category (urban = women/men/girls/boys/footwear/luggage/weddings/fabric/gift/collectibles; forma = accessories/beauty/hair/health/baby/crafts; common = the other 30 departments, per `suite-data.js` store lists): x1024, x1025 → common; x1030, x1031 → forma; p1001 → common; x1048 → common; x1061, x1062 → urban; x1043, x1044 → forma; x1067, x1068 → common; x1049 → common; x1017 → common; x1045, x1046 → urban; x1038, x1040 → common; x1073, x1074 → forma; x1029 → common; f12732, f29319 → urban; x1042 → common; x1035, x1037 → common; x1070 → common; x1022 → common; x1026, p1006 → common; x1032, x1034 → common; x1071, x1072 → common | 34 | `extra-products.js`, `seller:` lines |
| Future `created` dates moved Dec → Nov, same day (all Dec days ≤ 28, so valid in November): x1000 12-19→11-19, x1003 12-28→11-28, x1019 12-04→11-04, x1021 12-23→11-23, x1054 12-20→11-20, x1056 12-26→11-26, x1058 12-05→11-05, x1063 12-19→11-19, f12967 12-17→11-17 | 9 | `extra-products.js` |
| Base coupons given explicit `"min": 0` (10×). No behaviour change — suite.js already defaulted missing min to 0 — shape now uniform with extra coupons | 10 | `catalog.js` (e.g. line 190 SLEEP100) |
| f29114 "Puma Men Pack of 3 Socks": category accessories → men, sub "Hair Accessories" → "Underwear & Sleepwear", seller forma → urban (the store owning `men`) | 1 | `extra-products.js:32` |
| f34036 reviews 204 → 3. Total must be ≥ displayed samples (3) and ≤ sold (86); 3 is the smallest value satisfying both. (First set to 2 from the catalogue median reviews/sold ratio 0.027 × 86 ≈ 2.3, then corrected to 3 because the product shows 3 sample reviews — a total of 2 with 3 samples shown is self-contradictory.) | 1 | `extra-products.js:407` |
| `REVIEW_COUNT_DISPLAY_MISMATCH` resolved for 92 products (91 base via the new `reviews` field + f34036) | 92 | — |

No products deleted, no ids renamed (review/Q&A keys, images and
campaign references all still resolve). `extra-reviews.js` needed no edits:
all 104 keys match products, all stars 1–5, no orphan keys.

## Remaining — 110 issues

| Issue | Sev | Count | Why it stays |
|-------|-----|-------|--------------|
| Extra products' `reviews` total (9–237) vs 2–3 sample reviews rendered. The `reviews` field is never rendered anywhere (only `catalog.js:22` passes it through; PDP/histogram use `reviewsFor().length` and label them "sample reviews"), so nothing the shopper sees is wrong — but the field's meaning (claimed total) is unverifiable against the 2–3 texts. Fixing it "properly" would mean either deleting plausible totals or writing ~200 more unique reviews. Needs a lead decision — see proposal P3 below. | design | 103 | needs lead call (see P3) |
| p1001–p1007 show placeholder art (square 500×500 files, `image: "placeholder"`). No real spare images exist on disk (0 orphan images), so this cannot be fixed in the data files — needs real product photos (7 products: Bangla classic novel, kids' storybook, eReader, Bengali eBook bundle, acoustic guitar, cordless drill kit, wedding lehenga). | minor | 7 | needs real photos |

Also noted, not counted as issues: 71 products have no *own* Q&A and rely
on the department fallback (generic, e.g. "How do I pick the right size?")
— `questionsFor()` is never empty, so this is coverage, not a bug.
Review copy is heavily templated (the single most-repeated review sentence
appears 37× across products; reviewer names cycle through ~10 names) and
extra reviews carry no `date` while base reviews do (rendering handles the
absence fine — `suite.js` omits the date). Both are authenticity polish,
not data errors; rewriting 259 reviews was out of proportion for this slice.

## Link / infra checks (all via the live server, no tunnel)

- 195/195 product pages `GET /commerce.html?view=product&id=<id>` → **200**
  (static shell; per-id validity is JS-level and confirmed by import — all
  195 ids are in `products`/`byId`).
- All sitemap URLs → **200** (19 view URLs + 46 department URLs + `/`);
  sitemap department ids == taxonomy ids exactly, both directions.
- `robots.txt` → 200, valid (`User-agent: *`, `Allow: /`, sitemap pointer).
- `favicon.ico` → 200 (`image/x-icon`).
- Unknown path → **404** serving the branded `404.html` (1211 bytes,
  `text/html`), as designed.
- `catalog.js`, `extra-products.js`, `extra-reviews.js` → 200.
- `node --check` passes on every `public/market-assets/*.js`,
  `public/market-assets/data/*.js` and `server.mjs` after the fixes.
- Post-fix validator: **363 → 110** issues (0 critical, 0 major remain).
  Re-ran the full checker and the 271-URL sweep after the last edit.

## Shared-file fix proposals (NOT mine to edit — for the lead)

**P1 — XTRA10 alternative (data + one PDP line).** The data-side fix above
(unique codes) is live and correct, but if the lead prefers XTRA10 to stay
one sitewide "10% off" code, the alternative is: in `catalog.js`
`normalizeExtra()` drop the computed flat `off` for percent coupons
(keep `percent` + `min`) — `couponDiscountFor()` (`suite.js:191`) already
falls through to the percent path (`Math.floor(sub * percent / 100)`) when
`off` is absent, so no checkout-math change is needed. What *would* break
is the PDP line, which renders the flat off — hence P1b. **Do not apply P1
without also reverting the catalog.js:41 suffix**, or codes will mismatch.
Pick one fix, not both.
- P1b — File: `public/market-assets/suite.js`, line ~200 (`pdpCoupons()`):
  old `… — ${cash(entry.coupon.off)} off orders over …` renders `৳NaN` if
  `off` is absent; new text should render the percent when `off` is absent,
  e.g. `` `${entry.coupon.off ? cash(entry.coupon.off) + " off" : entry.coupon.percent + "% off"} orders over ${cash(entry.coupon.min ?? 0)}` ``.

**P2 — "1 sample reviews" grammar (suite.js, trivial).**

- File: `public/market-assets/suite.js`, line 385
- Old: `` `${reviewsFor(item).length} sample reviews` ``
- New: `` `${reviewsFor(item).length} sample review${reviewsFor(item).length === 1 ? "" : "s"}` ``
- Same string at line 443 (AI-overview bullet): old
  `` `Rated ${ratingFor(entry).toFixed(1)} out of 5 from ${reviewsFor(entry).length} sample reviews, …` ``
  → apply the same singular/plural guard.

**P3 — Show the review total (suite.js, resolves the 103 remaining design items).**

- File: `public/market-assets/suite.js`, line 385 (PDP review link) and
  line 538 (histogram)
- Old (385): `` `${reviewsFor(item).length} sample reviews` ``
- New (385): `` `${item.reviews ?? reviewsFor(item).length} reviews · ${reviewsFor(item).length} samples shown` ``
  (or equivalent wording; `item.reviews` is the claimed total, verified
  present on all 195 products after this slice's fix).
- Histogram (538) currently totals only the shown samples; optionally show
  the same total there. This is a display decision for the lead — the data
  side is now complete and consistent.

**P4 — Placeholder art (not a code fix).** p1001–p1007 need 7 real product
photos (see Remaining table). No data-file change can supply them.
