# Nook Deep Scan — Slice 03: Product Pages (PDP)

- **Worker:** 3 of 10 · **Date:** 2026-11-28 (01:24–02:10 Dhaka)
- **Scope:** PDP flows on `/commerce.html?view=product&id=<id>`. PDP renders entirely in
  `public/market-assets/suite.js` (`productPage()`, ~lines 327–396); `commerce.html` loads
  **only** `suite.js` — `market.js` contains no PDP rendering, only PDP-adjacent code
  (product-card links to PDP, cart add/save, recently-viewed / buy-again strips).
  Exclusive edit rights were `market.js` only; every `suite.js` fix below is a
  proposal with exact file/line/old/new for the lead to apply after worker 5.
- **Method:** full read of `market.js` (666 lines), `suite.js` PDP region (lines 150–560,
  770–830, 1104–1160, 1218–1465), `suite-data.js`, `discovery.js`; Node data audit over
  all 195 catalogue products (discount consistency, fields, images, stock, ratings,
  reviews, Q&A, variants); curl of 14 PDP shells + unknown/no id; AliExpress slice-03
  reference (`scan/ali/03-product-pages.md`) cross-checked.
- **Server:** live throughout (`node server.mjs`, pid 3037, port 3000). One transient
  `curl 000` at ~02:05 during verification, immediately 200 again on retry — no
  restart/kill by this worker; watchdog owns recovery.

## Verdict

PDP is functionally complete (gallery, variants, price, shipping options, store card,
reviews, Q&A, AI overview, specs, guides, related) but has **one critical content bug**
(out-of-stock items told "In stock"), a **major cart-cap hole on the homepage side**
(fixed here), and systematic **data/display mismatches** (rating vs review mean on
162/195 products; specs tab ignores attributes; single-image gallery; contradictory
delivery-day figures). No broken images, no discount errors, no missing descriptions.

## Found issues

| # | Issue | Severity | File / line | Evidence |
|---|---|---|---|---|
| F1 | AI overview says "In stock in this demo (0 units)" for out-of-stock products | critical | `suite.js:421` | `stockFor<=5 && >0 ? low-stock : "In stock (N units)"` — stock 0 falls in the else branch. Affects f3168, n22, n31 (stock 0); contradicts buy-box "Currently unavailable". |
| F2 | Homepage/cart add ignores `maxPerShopper` and stock — could add 99× a 1-pc-capped item, then checkout errors | major | `market.js` click handler (was ~line 525) | Only `Math.min(99, …)`; no `maxPerShopper`/`stockFor` check, unlike `suite.js` `addCart`/`add-quick`. Affects f9204, f20099, n44 (max 1) and 7 low-stock items. **FIXED** |
| F3 | Header rating disagrees with the mean of the displayed sample reviews on 162/195 products (mean \|diff\| 0.32, max 1.00) | major | `suite.js:360`, `:513` | e.g. s75/s60 header 4.4 vs review mean 3.50; f20099 4.6 vs 5.00. Histogram summary prints the catalogue rating next to bars that average differently. |
| F4 | Specifications tab shows only 5 generic rows (Product/Category/SKU/Variants/Supplier) — Brand and `attributes` never shown | major | `suite.js:475` | `attributes` exist for 91/195 products; the spec-sheet download already uses them (`suite.js:1106`). Compounded by data gap: 104/195 products have no attributes at all (see D1). |
| F5 | Gallery is a single image; no multi-thumb strip; 0/195 products have a `video` field, so the video thumb never renders | major | `suite.js:354–355`, `:402–404` | AE reference: 1 video + 5 images. `galleryThumbs()` is a dead no-op stub returning its argument. |
| F6 | Delivery-day figures contradict each other on one PDP: buy-box "Estimated 2–4 days" vs ship-option "3–5 days" vs shipping tab "2–4 days" | major | `suite.js:776–777` (`deliveryText`), `:119` (`shipOptionsFor` standard eta), `:477` (tab) | `deliveryRange` base is 3 days (→ 3–5), but `deliveryText` hardcodes 2–4. Non-Dhaka: 3–6 vs 5–7. |
| F7 | Free-shipping items still charged for Express (৳150) and Economy (৳40/৳80) on PDP and at checkout | major | `suite.js:119–121` (`shipOptionsFor`), `:124–130` (`checkoutShipFee`) | Only Standard honours `freeShipping`; express/economy fees ignore it, and `checkoutShipFee` returns express/economy fees before the `allFree` check. Affects 100 free-shipping products. |
| F8 | PDP header shows no sold count (rating · reviews · SKU only); AE shows rating · reviews · sold | major | `suite.js:360` | `salesFor` is used only in the AI-overview bullet and cards. Correction to `scan/ali/03-product-pages.md` row 6, which claims Nook shows sold count here — it does not. |
| F9 | Variants are single-dimension, generic, with no per-variant price/stock; 168/195 products show a lone "As pictured" button; all footwear gets EU 39–43 (incl. slip-ons); no size chart; selected variant resets on every repaint | major | `suite.js:366–368`, `:346`, `suite-data.js:1641–1651` (`variantsFor`) | No colour dimension (AE: Color × Size), no per-variant pricing (AE ref #8), no size-chart link (AE ref #9). |
| F10 | No Choice badge / coins note / free-shipping badge in the PDP info area, though 60 Choice and 100 free-shipping products exist; cards show them, PDP doesn't | major | `suite.js:357–370`, `promoTags` (`suite-data.js:147`) | `promoTags` renders only SuperDeals + bundle. AE ref #32–33: Choice badge and coins tag belong on the PDP. |
| F11 | Stars always render 5 filled ★★★★★ regardless of rating (PDP header, store card, histogram summary) | minor | `suite.js:360`, `:409`, `:513` | `reviewList` does it correctly with `★`.repeat; the three header spots hardcode the literal. |
| F12 | Product-card stars hardcoded ★★★★ regardless of rating | minor | `market.js` render (~line 448) | e.g. a 4.9-rated product showed 4 stars. **FIXED** |
| F13 | Q&A: every `<details>` starts `open` (all answers expanded) + the same hardcoded sample Q&A appears on every PDP | minor | `suite.js:481–495` | Seeded sample is redundant: `questionsFor()` returns ≥1 entry for all 195 products (own or department fallback). |
| F14 | "You may also like" and "Customers also viewed" draw from the same tiny same-category pool (2–4 items in 40+ small categories) → near-duplicate sections | minor | `suite.js:395–396` | No cross-category fallback; e.g. girls/boys/health categories show 2 tiles in both sections. |
| F15 | Clicking a ship option updates only the button class, not the "Shipping from ৳X · Get it by …" fee line | minor | `suite.js:470`, `:1313–1316` | Fee line goes stale until repaint. |
| F16 | Seller-published listings show zero sample reviews (`allReviews` excludes them) and the empty state reads "No reviews match this rating." | minor | `suite.js:502–506`, `:525` | Misleading copy when there are no reviews at all vs a filter with no matches. |
| F17 | Buy Now qty clamped to 99 only, not `maxPerShopper`; checkout then shows an error page instead of clamping | minor | `suite.js:828`, `:804–819` | `checkoutStockIssue` catches it, but the PDP should never offer an unfulfillable qty. |
| F18 | User-added reviews never move the header rating (`ratingFor` is static catalogue data) | minor | `suite.js:360`, `discovery.js:278` | After writing a review the header number is unchanged even though the histogram moves. |
| F19 | Review copy typos in data: n37 "The The finish…", n34 "…the good quality feels…" | minor | `suite-data.js:1067`, `:1040` | Data fix, see D2. |
| F20 | Recently-viewed / Buy-again / deals strip cards showed no rating | minor | `market.js` `stripCard` (~line 261) | **FIXED** |
| F21 | Stale cart quantities (e.g. qty 99 for a max-1 item) were kept at load; only `≤ 99` was enforced | minor | `market.js` cart init (was ~line 127) | **FIXED** (clamped at load; 0-stock entries dropped) |
| F22 | Quantity is a plain number input, not a −/qty/+ stepper (AE pattern) | design | `suite.js:464–466` | Caps are enforced; presentation only. |
| F23 | No hover-magnifier zoom; click-to-enlarge modal only | design | `suite.js:400` | AE ref #3. |
| F24 | No "Frequently Bought Together" / bundle block on PDP (only a bundle tag on cards) | design | `suite.js:395–396` area | AE ref #27: biggest PDP gap per AliExpress slice; Amazon-style 2–3 same-store companions + combined price. |
| F25 | Reviews: no sort (Most helpful / Newest), no "with photos" filter, no pagination, no reviewer country / variant-bought / attribute ratings, no seller replies | design | `suite.js:479–522` | AE ref #19–21. Histogram + filter + Helpful votes exist; sort/photos are the gaps. |
| F26 | No size chart / fit info for apparel | design | — (new) | AE ref #9. |
| F27 | Demo stock numbers leak into copy: AI overview "In stock in this demo (32 units)"; buy-box "In stock · Demo availability" | minor | `suite.js:421`, `:462` | Wording: stock figures are demo fiction; "Demo availability" labels it in one place but not the other. |
| F28 | `galleryThumbs()` dead stub | minor | `suite.js:402–404` | Returns its argument unused; remove or implement with F5. |

## Fixed (market.js only — exclusive ownership honoured)

| # | Fix | File / line | Verification |
|---|---|---|---|
| F2 | Cart add now enforces `min(maxPerShopper, stock)` per product across variants; load-time cart is clamped the same way (0-stock entries dropped); unavailable-item guard added (`!item \|\| !available(item)`) | `market.js:127–145` (`cartCap`, `cartProductTotal`, clamped init), `:573–585` (handler) | `node --check` OK; logic simulated against live data: f9204 (max 1) adds → 1,1,1; x1015 (stock 4) → 1,2,3,4,4,4; f3168 (stock 0) → refused; variant keys share one cap; minus path still works. First attempt had a headroom off-by-one (cap counted `previous` twice); caught by the simulation and corrected before finishing. |
| F12 | Card stars now match the numeric rating via new `stars()` helper (rounded fill + ☆ remainder) | `market.js:99–102`, `:448` | `node --check` OK; no literal ★★★★ left in `market.js`. |
| F20 | Strip cards (recently-viewed, Buy again, deals carousel) now show a rating line matching the product cards | `market.js:261` | `node --check` OK; seller listings (no numeric rating) still show no rating line, mirroring the card rule. |
| F21 | (part of F2) load-time clamp — see F2 row | `market.js:140` | Simulated: stored qty 5 for f9204 → 1; qty 99 for x1015 → 4; qty 2 for f3168 → 0 (dropped). Note: `suite.js` cart init does not clamp — lead may want it aligned so the two pages don't disagree about a stale cart. |

No other file was edited. `node --check public/market-assets/market.js` passes; home `/` 200,
`market.js`/`suite.js` 200, all 14 PDP shells below 200 after the edits. Server never
stopped/restarted by this worker.

## Remaining items (with why — all outside market.js)

### suite.js proposals (exact old → new; lead to apply after worker 5)

**S1 — F1 (critical).** `suite.js:421`
- Old: `    stockFor(entry) <= 5 && stockFor(entry) > 0 ? \`Low stock — only ${stockFor(entry)} left in this demo.\` : \`In stock in this demo (${stockFor(entry)} units).\`,`
- New: `    stockFor(entry) === 0 ? \`Currently unavailable in this demo.\` : stockFor(entry) <= 5 ? \`Low stock — only ${stockFor(entry)} left in this demo.\` : \`In stock in this demo (${stockFor(entry)} units).\`,`

**S2 — F3 (major).** `suite.js:513` (histogram summary shows catalogue rating over sample bars)
- Old: `<div class="hist-summary"><strong>${ratingFor(item).toFixed(1)}</strong><span class="stars">★★★★★</span><small>${total} review${total === 1 ? "" : "s"}</small></div>`
- New: `<div class="hist-summary"><strong>${(entries.reduce((s, x) => s + x.stars, 0) / total).toFixed(1)}</strong><span class="stars">★★★★★</span><small>${total} sample review${total === 1 ? "" : "s"} · catalogue rating ${ratingFor(item).toFixed(1)}</small></div>`
  (`entries`/`total` already in scope in `reviewHistogram()`.)

**S3 — F4 (major).** `suite.js:475` (specs tab)
- Old: `return \`<h2>${local("Specifications")}</h2><dl class="facts"><div><dt>Product</dt><dd>${esc(item.name)}</dd></div><div><dt>Category</dt><dd>${esc(categoryName(item))}</dd></div><div><dt>SKU</dt><dd>${esc(item.id.toUpperCase())}</dd></div><div><dt>Variants</dt><dd>${esc(variantsFor(item).join(", "))}</dd></div><div><dt>Supplier</dt><dd>${esc(store.name)}</dd></div></dl>\`;`
- New: same string with `<div><dt>Brand</dt><dd>${esc(item.brand ?? "—")}</dd></div>` inserted after the SKU row and `${Object.entries(item.attributes || {}).map(([k, v]) => \`<div><dt>${esc(k[0].toUpperCase() + k.slice(1))}</dt><dd>${esc(v)}</dd></div>\`).join("")}` inserted before the Supplier row.

**S4 — F6 (major).** `suite.js:776–777` and `:477` (one delivery-day figure everywhere)
- Old (`:776–777`): `(city === "Dhaka" ? t("Estimated 2–4 days", "আনুমানিক ২–৪ দিন") : t("Estimated 3–6 days", "আনুমানিক ৩–৬ দিন")) +`
- New: `(city === "Dhaka" ? t("Estimated 3–5 days", "আনুমানিক ৩–৫ দিন") : t("Estimated 5–7 days", "আনুমানিক ৫–৭ দিন")) +`
  (matches `shipOptionsFor` standard eta `:119` and `deliveryRange` base 3/5.)
- Old (`:477`, shipping tab): `<div><dt>Standard delivery</dt><dd>2–4 days to Dhaka; other locations vary.</dd></div>`
- New: `<div><dt>Standard delivery</dt><dd>3–5 days to Dhaka; other locations vary.</dd></div>`

**S5 — F7 (major).** `suite.js:119–121` and `:124–130`
- Old (`:120–121`): `{ id: "express", name: "Express delivery", fee: std + 90, eta: "1–2 days", range: fmtDay(fast) + " - " + fmtDay(fastEnd) },` and `{ id: "economy", name: "Economy delivery", fee: city === "Dhaka" ? 40 : 80, eta: "6–9 days", range: fmtDay(slow) + " - " + fmtDay(slowEnd) },`
- New: same objects with `fee: entry && entry.freeShipping ? 0 : std + 90` (express) and `fee: entry && entry.freeShipping ? 0 : city === "Dhaka" ? 40 : 80` (economy).
- Old (`:126–129`): `if (shipOption === "express") return std + 90;` / `if (shipOption === "economy") return city === "Dhaka" ? 40 : 80;` (before the `allFree` computation)
- New: compute `allFree` first and `if (allFree) return 0;` before the express/economy branches.

**S6 — F8 (major).** `suite.js:360` (sold count in PDP header)
- Old: `<a href="#product-tabs" data-do="product-tab" data-value="reviews">${reviewsFor(item).length} sample reviews</a>`
- New: `<a href="#product-tabs" data-do="product-tab" data-value="reviews">${reviewsFor(item).length} sample reviews</a><span class="muted"> · ${salesFor(item).toLocaleString()} sold</span>`
  (`salesFor` is already imported in `suite.js`.)

**S7 — F10 (major).** `suite.js:362–364` (Choice / coins / free-shipping line in PDP info)
- Old: `      ${saveLine(item) ? \`<p class="save-line big">${saveLine(item)}</p>\` : ""}\n      ${promoTags(item)}`
- New: `      ${saveLine(item) ? \`<p class="save-line big">${saveLine(item)}</p>\` : ""}\n      ${item.choice ? \`<p class="coins-note">Choice · Extra 1% off with coins</p>\` : ""}${item.freeShipping ? \`<p class="ship-note">Free shipping</p>\` : ""}\n      ${promoTags(item)}`

**S8 — F11 (minor).** `suite.js:360`, `:409`, `:513` (stars match the number)
- Add near `ico` (~line 236): `const stars = (rating) => { const filled = Math.max(0, Math.min(5, Math.round(rating))); return "★".repeat(filled) + "☆".repeat(5 - filled); };`
- Replace the literal `★★★★★` in the three spots with `${stars(ratingFor(item))}` (`:360`, `:513`) and `${stars(storeRating(store))}` (`:409`).

**S9 — F13 (minor).** `suite.js:481–495` (Q&A)
- Old: `<div class="qa-list"><details class="qa-item" open><summary>Can I order a sample before buying in bulk?</summary><p>Yes. Open the Wholesale purchase option and choose Request a sample.</p></details>${questionsFor(item)`
- New: `<div class="qa-list">${questionsFor(item)`
- Old (two places, `:484` and `:493`): `<details class="qa-item" open><summary>`
- New (both): `<details class="qa-item"><summary>`

**S10 — F14 (minor).** `suite.js:395–396` (related rails need a cross-category fallback)
- Old (`:396`): `${tiles(topSellersIn(item.category).filter((other) => other.id !== item.id).slice(0, 6))}`
- New: `${tiles([...topSellersIn(item.category).filter((other) => other.id !== item.id), ...topSellersInAll().filter((other) => other.category !== item.category && other.id !== item.id)].slice(0, 6))}`
  (Same fallback pattern for `:395` "You may also like" if the lead wants both rails full; `topSellersInAll` already exists ~line 770.)

**S11 — F15 (minor).** `suite.js:1313–1316` (ship-option click refreshes the fee line)
- Old: `    shipOption = value;\n    write("ship-option", value);\n    document.querySelectorAll(".ship-option").forEach((x) => x.classList.toggle("selected", x === control));`
- New: same three lines plus `const feeLine = document.querySelector(".ship-fee-line"); if (feeLine) { const opt = shipOptionsFor(deliveryCity(), item).find((o) => o.id === value); if (opt) feeLine.textContent = \`Shipping ${opt.fee ? cash(opt.fee) : "Free"} · Get it by ${opt.range}\`; }`

**S12 — F16 (minor).** `suite.js:525` (honest empty state)
- Old: `: '<p class="muted">No reviews match this rating.</p>';`
- New: `: allReviews().length ? '<p class="muted">No reviews match this rating.</p>' : '<p class="muted">No reviews yet — be the first to review this item.</p>';`

**S13 — F17 (minor).** `suite.js:828` (Buy Now respects max-per-shopper)
- Old: `          Math.max(1, Math.min(99, Math.trunc(Number(p.get("qty"))) || 1)),`
- New: `          Math.max(1, Math.min(item.maxPerShopper ?? 99, Math.trunc(Number(p.get("qty"))) || 1)),`

**S14 — F9 (major, partial one-liner).** `suite.js:346` (stop resetting the chosen variant on repaint)
- Old: `  chosen = variants[0];`
- New: `  if (!variants.includes(chosen)) chosen = variants[0];`
- Rest of F9 (multi-dimension Color × Size variants, per-variant prices, size chart) is design/data work, no one-line fix — see Remaining design items.

**S15 — F28 (minor).** `suite.js:402–404`: delete the dead `galleryThumbs()` stub, or implement it as part of F5.

### Design items (lead decision; AE reference rows cited)
- F22 stepper, F23 hover zoom, F24 Frequently Bought Together, F25 review sort/photos/pagination/seller replies, F26 size chart. All grounded in `scan/ali/03-product-pages.md` rows #2–3, #9, #10, #19–21, #27. F5 gallery (multi-thumb + video) needs catalogue data first (see D3).

### Data fixes (for the data agent / lead — not code files I own)
- **D1 — attributes missing on 104/195 products.** Full list: f59263, f29114, f48123, x1015, x1016, x1023, x1024, x1025, x1030, x1031, f18461, f36934, f56026, p1001, p1002, f4729, f34036, x1047, x1048, x1061, x1062, x1005, x2000, x1043, x1044, x1065, x1066, x1067, x1068, x1063, x1064, x1049, x1050, f18653, f12967, f9036, x1059, x1060, x1053, x1054, x1017, x1018, x1045, x1046, f42419, f47154, x1038, x1039, x1040, x1073, x1074, x1019, x1020, x1010, x1011, x1012, x1028, x1029, p1003, p1004, x1013, x1014, f12732, f29319, f39386, f21379, f1855, x1055, x1056, x1006, p1005, x1041, x1042, x1035, x1036, x1037, x1003, x1004, x1051, x1052, x1069, x1070, x1057, x1058, x1008, x1009, x1021, x1022, x1000, x1001, x1007, x1026, x1027, p1006, x1032, x1033, x1034, f10406, p1007, x1071, x1072, f26960, f51832, f3954. (Almost all `x*`/`p*` extra products plus 15 `f*` ones.) Blocks S3, AI-overview detail, People-also-searched richness, and search facets for those products.
- **D2 — review typos.** `suite-data.js:1040` (n34): old `"copy": "The Black finish looks even better in person, and the good quality feels solid for the price. …"` → new `"…and the quality feels solid for the price. …"`. `suite-data.js:1067` (n37): old `"copy": "The The finish looks even better in person, and the Gift Hamper feels solid for the price. …"` → new `"The Gift Hamper finish looks even better in person, and the Gift Hamper feels solid for the price. …"` (or drop the duplicated "The").
- **D3 — gallery data.** 0/195 products have `video`; 1 image each. Needs `images[]` / `video` fields before F5 can be built.
- **D4 — rating vs review mean (F3).** Either adjust the 162 mismatched `rating` fields toward their sample-review means, or accept S2's display-side labelling. Data decision for the lead; do not silently rewrite ratings.

## Verified OK (evidence, not assumed)

- **Price block:** 187/195 discounted, 0 discount mismatches (stored % vs computed from price/original within ±1); old price struck through, "−% off" badge, "Save ৳X" line.
- **Images:** 0 missing main images across 195 products; all 5 referenced `-deal.webp` files exist (f9204, s75, f17429, f47359, f20099).
- **Fields:** all 195 have name, description (77–184 chars), brand, sub, photo; no bad categories; no price ≤ 0.
- **Stock paths:** 3 stock-0 (f3168, n22, n31) → PDP "Currently unavailable" + Contact supplier, no Add to Cart; 7 stock 1–5 → "Only N left — order soon" badge; max-per-shopper on PDP enforced (`addCart`, `updateAmount`, `checkoutStockIssue`) for f9204/f20099/n44 (max 1).
- **Store card:** name, focus, city, since, feedback %, followers, Follow/Following toggle, Visit store, Message — all present (`suite.js:409`).
- **Reviews:** histogram with clickable bars, rating filter dropdown, Write-a-review form, Helpful votes with one-vote dedup (`review-helpful-voted`); every product has ≥1 Q&A entry (own or department fallback).
- **AI overview:** stays labelled generated ("Generated summary — … It is not a buyer review", `suite.js:425`).
- **Guides:** manual + spec-sheet downloads work via Blob `.txt` (`downloadGuide`, `suite.js:1104`); spec sheet already includes attributes.
- **People also searched / related:** chips from sub/brand/category/attributes; both related rails render (thin in small categories — F14).
- **Coupons:** 25 products have coupons + 3 store coupons (URBAN5/FORMA8/COMMON5) + NOOK10; clip/copy works.
- **Routing:** unknown id (`?id=zzz-nope`) and missing id both → "Product not found" page, HTTP 200 shell.
- **PDP shells curled 200 (14 ids, all departments):** f39988, f9204, s75, f17429, f3168, n22, x1015, f20099, n01, s60, f59607 (sari — correctly gets "As pictured", not sizes), n37, n34, f47359. Home `/`, `market.js`, `suite.js` all 200 after edits.

## Cross-slice re-verification

`scan/nook/` was empty when this slice ran (no other worker notes yet), so no other
slice's fixes existed to re-verify. Instead I did a second read-only pass over the PDP
flows (re-read `suite.js` PDP handlers + `discovery.js` rating/stock helpers) and
re-curled all 14 PDP shells after the `market.js` edits — all 200, no regressions
observed. The AliExpress slice-03 note was cross-checked row by row; two of its
claims were corrected above (sold count, F8; and its row-11 card-urgency line
attribution — the "Only N left" card line lives in `market.js`, not `suite.js:421`,
which is the AI-overview bullet).
