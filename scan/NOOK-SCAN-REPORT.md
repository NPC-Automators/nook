# Nook Market — 5-Hour Deep Scan Report

**Scan lead:** Nook scan lead subagent (session ab20925b), reporting to the program head.
**Scan window:** 2026-11-28 ~01:22 – ~03:10 Dhaka (lead's fix + verification phase; the 10 workers ran 01:22–01:55 Dhaka).
**Project:** `~/workspace/nook` — static frontend, `node server.mjs` on port 3000.
**Scope:** frontend only. No git push was made during the scan. The live server was never stopped; the `nook-live-watchdog` cron (every 2 min) stayed in place.
**Theme:** AliExpress-style (measured palette: white #FFFFFF, near-black #191919/#181818, sale red #F00633, SuperDeals #FD384F, old price #606472, green #018942, Choice pale yellow #FBEA9C, black stars, pills, borderless white cards).

## How the scan ran

10 workers, one per slice, with exclusive file ownership. Shared-file fixes were filed as exact proposals and applied by the lead sequentially. Worker notes: `~/workspace/nook/scan/nook/<slice>.md`. AliExpress-side findings used by workers live in `~/workspace/nook/scan/ali/*.md`.

| # | Slice | Owner files | Found | Fixed by worker | Fixed by lead | Remaining |
|---|-------|-------------|-------|-----------------|---------------|-----------|
| 01 | Homepage render + visual QA | index.html, storefront.js, storefront.css | 18 | 13 | 5 | 1 |
| 02 | Search + category + department | discovery.js, taxonomy.js | 13 | 10 | 10 | 4 |
| 03 | Product pages | market.js (PDP), suite.js PDP parts | 28 | 4 | 11 | 13 |
| 04 | Cart + checkout + orders | suite-data.js, commerce.html | 42 | 3 | 18 | 21 |
| 05 | Account + coins + coupons + wishlist | suite.js account views | 22 | 22 | 5 | 6 |
| 06 | Seller Center + registration | seller.js | 45 | 25 | 4 | 16 |
| 07 | Deals + Choice + bundles | market.js deals sections | 27 | 0 | 26* | 1 (+1 gap) |
| 08 | Design system + theme | market.css, suite.css | 35 | 21 | 2 | 12 |
| 09 | Data integrity | catalog.js, data/extra-*.js | 363 | 252 | 2 | 109 |
| 10 | Performance + code hygiene | server.mjs, package.json | 21 | 8 | 5 | 8 |
| **Total** | | | **614** | **358** | **88** | **192** |

\* Slice 07: 24 of its 27 counted items + 3 extra gaps fixed (G1 re-file, G3 bundle carousel, G4 shared sale constants). Its remaining item is D2 (strip-card border); G2 (Welcome Deal) remains as a product gap.

**Totals: 614 issues found, 446 fixed (358 by workers, 88 by the lead). Remaining inventory is enumerated in §4 (192 items by worker-note counting).** Note on arithmetic: found − fixed does not equal remaining, because the workers' counts overlap — one found issue often carried several fix proposals (e.g. slice 02: 13 found, but 10 in-file fixes + 10 shared-file proposals), and some items were partially fixed (e.g. slice 01 #14: size alignment fixed, swipe left). The §4 list is the authoritative remaining inventory; the table's per-slice remaining counts follow the workers' own numbering.

## 1. Most important fixes (the ones that were actually lying to shoppers)

1. **"Up to 90% off" was false — max discount is 40%.** Black Friday banners (homepage, categories, department, deals page) now read `Up to 40% off` from a computed `maxDiscount()`, and hide entirely after the sale ends (Dec 4, 2026, 10:59 GMT+6, shared `SALE_END` constant). — suite.js, market.js, suite-data.js
2. **Stacked coupons drove order totals negative.** Simulated: subtotal ৳700 + NOTE500+DRILL500+BLOCKS300 → total −৳540. Discounts are now capped at the subtotal everywhere and the total is floored at ৳0. — suite.js
3. **Coupons were unscoped.** Any product/store code discounted any cart. Product coupons now require that product in the cart; store coupons require an item from that store; the applied-coupon line says when a code "doesn't apply to this cart". — suite.js
4. **XTRA10 (shared by 15 products) collapsed to one flat ৳560** instead of 10% off the subtotal — it lost ৳6,543 on a ৳71,030 order. Percent codes now pay their percent (`off: 0` forced in `allCoupons()` + hero tiles); codes are also distinct per product in the data. Harness-verified: 10% of a ৳14,400 subtotal now pays ৳1,440, not the baked ৳720. — suite.js, market.js, catalog.js
5. **Bundle prices were display-only.** Cart, checkout and order totals charged retail × qty. New `effectiveUnitPrice()` (seller-promo bundle, else product bundle, else retail) is now used in subtotal, cart lines, mini-cart, checkout summary and order pages. Harness-verified for both bundle kinds. — suite-data.js, suite.js, market.js
6. **Free-shipping bar lied.** It promised free shipping at ৳1,500 but checkout still charged ৳60/৳120. `checkoutShipFee` now honours the threshold and all-free-shipping carts (Standard free; Express +৳90 upgrade; Economy ৳0 when Standard is free), and checkout radio labels are rebuilt from the same function so labels can no longer go stale on city change. — suite.js
7. **Cart ignored max-per-shopper.** A 1-pc-capped item could be added 99×. Qty is now clamped to `min(99, maxPerShopper, stock)` at load, on add, in the qty input, and in Buy Now. — suite.js, market.js
8. **"Extra 1% off with coins" was false for new users** (0 coins, and coins pay ৳10 per 100, not 1%). The Choice bonus is real when the coins toggle is on and balance ≥ 100 (worker 5 implemented `choiceBonus()`), but every card now honestly says "Pay with coins at checkout". — suite.js, market.js, storefront.js
9. **AI overview told out-of-stock products "In stock in this demo (0 units)".** Now "Currently unavailable in this demo." — suite.js
10. **Registered sellers' products sold under Urban Thread Co.** `merchantListings()` hardcoded `seller: sellerStoreId`; new stores now keep their own seller id, so their storefront grid is no longer empty and their PDP store-coupon line appears. — suite-data.js, suite.js
11. **Checkout had no phone field and dropped recipient/address from orders; there was no order confirmation.** Form now has Phone + pre-fills from the default saved address; orders record recipient/address/phone; a "Demo order … placed" banner shows on the orders page. — suite.js
12. **"Today's deals" included a sold-out product (n22) and "Top selling"/"Best price" labels meant different things on different pages.** Sold-out items are excluded from deals; both labels now use one definition each (top-10 overall / cheapest per category). — market.js, suite.js
13. **149 of 256 subcategories (58%) were empty dead ends.** Empty subs are now hidden in the mega-menu flyout, the category directory, and department pages (no products invented). — suite.js, storefront.js, discovery.js
14. **Blue-dash artifact (from the earlier repaint) was already fixed by the build; re-verified 0 blue pixels remain.**

## 2. Lead fixes by file

### suite-data.js
- `merchantListings()`: `seller: entry.seller ?? sellerStoreId` (registered stores keep their seller id).
- New exports: `effectiveUnitPrice(entry, qty)` (bundle-aware unit price for all totals), `NOOK10_CAP = 500`, `SALE_END` + `isSaleLive()`, `maxDiscount()` (computed from the live catalogue).
- Deleted dead `categoriesWithStock`.
- Fixed two review typos in `productReviews` ("The The finish…" → "The finish…", "the good quality feels…" → "the quality feels…").

### discovery.js
- `ratingFor()` now blends user-written reviews from localStorage into the catalogue rating (catalogue rating weighted by its review total; local reviews count once each).

### suite.js (~70 changes)
- **Coupons/shipping/totals:** `allCoupons()` forces `off: 0` for percent codes, NOOK10 cap from constant, scope fields (`product`, `store`); `couponDiscountFor()` enforces scope; `appliedDiscount()` caps at subtotal; `couponValue()` threads cart entries; `shipOptionsFor()`/`shipFeeFor()`/`checkoutShipFee()`/`checkoutShipOptions()` implement the free-shipping threshold + Express uplift; `subtotal()` uses `effectiveUnitPrice()` and skips unavailable items; `choiceBonus()` uses `effectiveUnitPrice()`; totals floored at ৳0.
- **Honesty:** Black Friday banners computed + sale-live gated; "Extra 1% off with coins" → "Pay with coins at checkout"; save-lines percent-aware and no longer claim "New shoppers save"; PDP coupon lines show "10% off orders over ৳1,000" / "on any order" instead of "off orders over ৳0"; AI-overview stock bullet; delivery text "3–5 days" Dhaka / "5–7 days" elsewhere; `fmtDay()` uses Asia/Dhaka.
- **PDP:** `stars()` helper replaces hardcoded ★★★★★ (richCard, PDP header, store card, histogram, followed tab); specs tab lists `attributes`; Q&A `<details>` no longer start open; related rails deduped; histogram shows catalogue rating + sample mean + "N sample reviews · M total"; ship-fee line refreshes on option click; Buy-Now validates `?variant=` and clamps qty.
- **Search/department:** empty subs hidden (`subResultCounts`); page clamp; discount/rating/new sorts on search + department; attribute filters OR-within-key / AND-across-keys; pager + price presets keep brand/seller/rating/attrs/freeship/choice/deals.
- **Cart/checkout:** per-store subtotals + line totals at effective prices; cart qty clamp; empty-cart primary CTA is now "Explore items" (was a fake "Sign in"); trust block deduped + unavailable-items note; checkout Phone field + default-address pre-fill; ship-options fieldset re-renders on refresh; Subtotal row; `recordCheckoutPreview()` now threads entries, adds `expiresAt` (+30 min) and caps total; submit handler records recipient/address/phone, caps total, writes `just-placed-order`.
- **Orders:** full `orderPage()` rework — seller/buyer status words aligned ("Unfulfilled" → "Order placed"), "Completed" counts as delivered, date line, per-item effective prices, per-item Review links, return button gated to delivered orders, badge tone by status (only Cancelled is red), returns show timestamp + Declined-red badge, dispute details + seller replies shown, `justPlacedBanner()`. Track modal: Cancelled → "This demo order was cancelled."; Completed → last step current; `done`/`current` timeline classes. Return form gained a Details textarea; return submit gated to delivered orders, stores `at`, closes the dialog on refusal.
- **Coupons UX:** applying a clipped coupon on the checkout page no longer reloads the page and wipes typed details (totals refresh in place). Dead `coupon` variable removed (declaration + 4 assignments). `unsave-later` no longer falsely confirms for unavailable items. Cart-qty `change` handler clamps to `min(99, maxPerShopper, stock)`.
- **New tabs (built, not faked):** **Payment** tab — demo masked methods only (last 4 digits, `nook-market-payments`, add/remove, no real numbers) — and **Addresses** tab (`nook-market-addresses`, add/list/delete/set-default). Header menu repointed: Payment → payment tab, "Settings" → "Profile", Disputes → orders returns tab (storefront.js).

### market.js
- Imports `read`/`write`/`bundleFor`/`bundleTag`/`effectiveUnitPrice`/`NOOK10_CAP`/`SALE_END`/`isSaleLive`/`maxDiscount` from suite-data.js; local duplicate `read`/`write` deleted.
- `couponCodes`: percent codes forced `off: 0`, NOOK10 cap from constant; hero tiles + deals coupon chips percent-first with cap text.
- `renderDealsView`: computed "Up to 40% off" + sale-live gating, sold-out excluded, deal pills moved above the carousel, duplicate "Recommended" heading removed, **Bundle deals carousel** added.
- `stripCard`: SuperDeals/Choice/discount badges, save line, bundle tag, urgency line ("Only N left" at stock ≤ 5).
- Card: honest save-line (percent-aware, hidden in bulk mode), coins-note reworded, Choice filter label localised.
- Empty state gained a working "Clear filters" recovery; Clear is now a true clear (drops category/sub/brand/seller/rating/min/max/deal/stock/attrs); switching a category pill resets stale filters.
- `searchOptions` includes "deals"; mini-cart row + line total + subtotal use `effectiveUnitPrice()` (unavailable excluded); `photo()` lazy-loads `-deal` images.

### storefront.js
- `stars()` helper; store-card ★★★★ replaced with real stars; save-line + coins-note honest (same wording as market.js).
- `renderFlyout` hides empty subs via `subResultCounts`.
- Search-department select gained a "Today's deals" option.
- Account menu: Payment → payment tab, "Settings" → "Profile", Disputes → orders returns tab.
- Mega-menu ArrowUp/ArrowDown keyboard navigation between department rows.

### seller.js
- `checkoutPreviewFresh()` (30-min expiry via `expiresAt`, else `updatedAt` + 30 min); `abandonedPage()` and the `seller-checkout` detail modal ignore stale previews instead of listing dead "incomplete checkouts" forever.

### Data files
- `data/extra-products.js`: x1045 (Train Whistle) + x1046 (#4 Gold Jumbo Candle) re-filed from sub "Gift Cards" → "Gifts by Occasion"; no product remains in "Gift Cards".
- `data/extra-reviews.js`: 40× "Delivery usually takes 2–4 days inside Dhaka" → "3–5 days" (matches the site's delivery text).

### CSS / HTML
- `storefront.css`: full token sweep (21 off-palette values → theme tokens: #201c1d→#191919, #111→#191919, #eee→#e5e5e5, maroon-tinted shadows/backdrops → neutral `rgb(25 25 25 / …)`, scrollbar greys → #606472, department-tile pastels → #f5f5f5, #f7de7e→#fbea9c, #fbdcdc→#feebeb, #006a4e→#018942, #f42a41→#f00633); `.store-grid .product-card` border → 0; mobile `--deal-size` aligned to market.css (`max(124px, 35cqi)`, was `clamp(154px, 55cqi, 238px)`) and mobile `.deal-card` height 252px → 210px.
- `index.html`: module `<script>` moved after the three CSS links; dangling `aria-labelledby="deals-view-title"` removed; duplicate footer "SuperDeals" link removed; four platform-homepage social links replaced with "Demo store — Nook has no social profiles yet."
- `commerce.html`: `<noscript>` fallback added.
- `404.html`: link hover `#f00633` → `#000` (theme: black CTAs, red is price/deal only).
- `suite.css`: `.timeline li.done` (muted) / `.timeline li.current` (ink, bold) rules for the fixed track modal.

## 3. Decisions the lead made (conflicts / trade-offs)

- **C4 "Extra 1% off with coins" vs worker 5's `choiceBonus()`:** the bonus is real when the coins toggle is on and balance ≥ 100, but the claim is still false for new users with 0 coins. Decision: reword everywhere to "Pay with coins at checkout"; the 1% bonus keeps working silently and the coins wallet explains it.
- **Express shipping for free-shipping items:** worker 3 proposed Express free; worker 7 + worker 4 said Express is a paid +৳90 upgrade and only Standard is free. Decision: worker 7's version (Standard free, Express +৳90, Economy ৳0 when Standard free).
- **XTRA10:** worker 9's data fix (distinct suffixed codes) + worker 7's runtime fix (force `off: 0` for percent codes) are combined — they are compatible, not alternatives. Worker 9's P1 alternative (drop `off` in `normalizeExtra()`) was rejected: pick one fix, not both; the suffix is the live one.
- **Worker 7 M10 wallet fix** (drop `slice(0,12)`) was already done by worker 5's wallet rebuild — verified, not double-applied.
- **Worker 4 P-M6/P-M7** (seller dispute lookup / refund write-back) were already fixed by worker 6 — verified in seller.js, not double-applied.
- **Worker 6 P3** (conditional "Sell on Nook" routing) is moot: `sellerPage()` renders the Seller Center dashboard directly for the active store, so the link already lands on Seller Center.
- **Worker 1 P2** (swipeable mobile strip) skipped: without a visual check, the two-row stacking risk on the mobile hero is not acceptable. P1 (size alignment) applied.
- **Worker 3 S5** (Express free) superseded — see Express decision above.
- **Worker 3 S2 + worker 9 P3** (histogram + review total) combined into one edit: catalogue rating + stars + "N sample reviews · M total · sample mean X.X".
- **Worker 3 D1** (104 products missing attributes): attributes NOT invented; left as remaining.
- **Dead fonts (dm-sans + instrument, 58 KB):** worker 8 did not wire them up; left in place — deleting font files without a visual check risks breaking a font stack the lead cannot render. Minor size cost only.
- **No CSP, no Range support, localhost sitemap host:** left deliberately — CSP could break the live site and cannot be visually verified from here; tunnels are ephemeral so no stable public host exists for the sitemap.
- **Seller.js shipping-template windows ("2–4 days")** are seller-configurable settings, not buyer-facing copy — left, noted here.
- **W10 R-2** (duplicate `badge` helper across modules): cosmetic cross-module refactor risk, left.
- **"1 sample reviews" grammar** (worker 9 P2): the new PDP line still says "N sample reviews" — singular case not handled; left as remaining (trivial, listed in §4).

## 4. Remaining issues (enumerated in §4; ~192 by worker-note counting)

### Needs a backend — never faked (demo labels kept)
- Real payments, real auth/login, real email/SMS, real carrier tracking, live chat, video assets, image-search backend, real fulfilment. All current behaviour is labelled demo.
- No countdown timer anywhere — deliberate: live AliExpress has none.
- Notifications centre (worker 5 R3); gift-card purchase flow (no buyer flow exists; the two misfiled gift items were re-filed, not deleted).
- Welcome Deal for new shoppers (worker 7 G2) — no buyer-facing flow.
- Partial refunds buyer-side; invoice generation; orders CSV export; cancel-order flow; gift option at checkout.

### Needs real data / assets (not invented)
- **149 subcategories still have no products (58%)** — they are now hidden everywhere instead of dead-ending, but the catalogue gap is real (worker 2 R1). ~61 subs were empty at build time; hiding applied, products not invented.
- **7 products ship with placeholder art** (p1001–p1007: Bangla classic novel, kids' storybook, eReader, Bengali eBook bundle, acoustic guitar, cordless drill kit, wedding lehenga) — need real photos; none spare on disk.
- **8 catalogue mis-assignments** (worker 2 R2): f9036 Formal Shoes subbed Sport Shoes; x1031 diaper subbed Baby Clothing; n27 PaperLine notebook subbed Stationery; f56026 lipstick subbed Skin Care; f36934 perfume subbed Skin Care; f51832 bra subbed Dresses; f21379 track pants subbed Underwear & Sleepwear; x1053 phone-stand matches gaming/Controllers by name.
- **104 products have no attributes** (worker 3 D1) — specs tab shows only what exists; attributes not invented.
- **0/195 products have video** (worker 3 S6); single-image galleries throughout.
- Extra products' `reviews` totals (9–237) vs 2–3 sample reviews rendered — PDP now honestly labels them "sample reviews" and shows the total; the gap between total and samples is a data limitation.
- Header rating vs displayed review mean disagrees on 162/195 products (max diff 1.0) — histogram now shows both the catalogue rating and the sample mean; unifying them needs a data decision (which number is canonical).
- Joint facet counts (AliExpress greys out impossible combinations) not built (worker 2 R3).

### Design / UX backlog (accepted or needs a visual check)
- Mobile deal-carousel swipe (worker 1 P2) — skipped, needs a visual check at 390px.
- Strip cards keep a 1px border (worker 7 D2) — borderless theme vs white-on-white delineation; worker 8 kept 1px borders deliberately on cards.
- Brand-red contrast 4.39/3.90/3.59:1 (worker 8) — accepted, measured AliExpress palette.
- 9px badge text, `--red-deep` naming debt, split deal-card rules, dead `.suite-footer small` margin, unused `--ax-blue`/`--ax-pinkhot` tokens, floating-rail narrow-screen behaviour, `.footer-seo` dual definition (verified complementary), `.trend` no mobile override (verified fits 360px) — all worker 8 accepted deviations.
- Frequently Bought Together, review sort/photos/pagination/seller replies, size chart, multi-dimension variants with per-variant price/stock (worker 3 F9/F24/F25) — design items, not built.
- Reorder button, steppers/select-items/clear-cart in cart, saved-payments selector at checkout (tab exists; checkout still offers only the 3 demo methods), address selector at checkout (pre-fill from default exists; no picker), followed-store sorting/new-arrivals, coupon expiry model, gift cards, coins never expire, profile avatar.
- Seller R1–R15 demo constraints left as-is: hardcoded demo figures (sidebar ★ 4.8 · 1,240 followers for every store, performance score 96, "Avg response 3h 12m", coins issued/redeemed, campaign results, store-profile rating card); campaign event dates hardcoded (Nook Big Sale Dec 5 / join by Dec 1, Winter Fest Dec 20, SuperDeals Jan 5 — go stale after December); affiliate code `NOOK-UT-2026` hardcoded for every store, links use placeholder `nook.example`; DS Centre picker limited to first 60 products; bundle/store-category/featured pickers limited to first 10–12 listings; product modal drops Choice when free shipping off, zeroes compare-at ≤ price, Duplicate doesn't copy variant stock, units hidden when editing; generic record tabs always "Local draft", staff has Edit but no Delete; customers list never grows with new local orders; finances 5% fee doesn't reconcile with per-order fees; no email-uniqueness check, password stored plaintext in draft (disclosed demo-only); analytics top products/categories/search terms/traffic are marketplace-wide or hardcoded; store-sale scope uses department labels (first 12) as values; "Mark all read" also clears message threads; overview "Top products this week" is marketplace-wide; "in business since" year input hardcodes max 2026; renamed store doesn't update sidebar until reload.
- "1 sample reviews" singular grammar (worker 9 P2) — trivial, not fixed.
- Dead fonts dm-sans + instrument (58 KB, zero refs) — left in place (see §3).
- `npm run check` is syntax-only; no Range support; no CSP; sitemap host is localhost; 26 CSS selectors defined in 2 files each; unoptimized largest image x1069.webp (290 KB).

### Verified already-fixed, do not re-file
Worker 4 P-M6/P-M7 (seller dispute/refund write-back), worker 5 P4 (My Coins link), worker 6 P3 (conditional Sell-on-Nook routing), worker 7 M10 wallet side, worker 7 G4 constants (now in suite-data.js).

## 5. Final verification

- **`npm run check`: exit 0** — all 13 JS files (`server.mjs`, `catalog.js`, `discovery.js`, `suite.js`, `suite-data.js`, `market.js`, `storefront.js`, `seller.js`, `icons.js`, `taxonomy.js`, `store-language.js`, `data/extra-products.js`, `data/extra-reviews.js`).
- **Lead harness `scan/harness-lead.mjs`: 24/24 PASS** — maxDiscount 40, NOOK10 cap 500, sale live until Dec 4 2026 10:59 GMT+6, base-bundle pricing (retail below threshold, bundle unit at threshold, line total), seller-promo bundle via seeded campaign (retail below, 20% off at threshold), XTRA10 percent path (10% of subtotal, scales; baked flat ৳720 correctly ignored), max-per-shopper data (3 capped products, all ≥ 1), stock never negative, free-shipping data (100 of 195), product coupons (25), x1045/x1046 re-file, no product in "Gift Cards", ratings within 0–5.
- **Curl sweep (localhost:3000, live server, never stopped):** home, search, department, deals, categories, cart, checkout, orders, orders returns tab, all 10 account tabs (overview, saved, profile, addresses, payment, messages, coupons, coins, followed, recent), seller, seller-register, sitemap.xml, robots.txt, favicon.ico — **all 200**; unknown path correctly **404**; **all 195 product pages 200, 0 bad**.
- **Assets:** suite.js / market.js / storefront.js / seller.js / suite-data.js / catalog.js / discovery.js all 200 with gzip (suite.js 98,534 → ~34 KB over the wire; seller.js 151,141 → ~40 KB).
- **Leftover-literal audit:** 0× "Up to 90% off", 0× "Extra 1% off with coins" (one code comment updated), 0× "New shoppers save", 0× dead `coupon =` assignments, 0× hardcoded ★★★★★ literals, 0× `galleryThumbs` / `categoriesWithStock` references, 0× "2–4 days" in buyer-facing JS, 0× remaining off-palette tokens in storefront.css (all 21 swept values verified gone), 0× "Gift Cards" sub remaining.
- **Not verified by the lead:** no live-browser render was possible from this subagent (no browser access); visual/layout checks at mobile widths (especially the 390px deal carousel) and the new Payment/Addresses tabs' rendered appearance still need a human or browser pass. The Serveo tunnel link from the perfection pass was not re-verified this session — all checks above ran against localhost:3000.

## 6. Files changed by the lead (this session)

`public/market-assets/suite.js`, `suite-data.js`, `discovery.js`, `market.js`, `storefront.js`, `seller.js`, `data/extra-products.js`, `data/extra-reviews.js`, `storefront.css`, `suite.css`, `public/index.html`, `public/commerce.html`, `public/404.html`. No other files touched. No git push. Server left running on port 3000 under the existing watchdog.
