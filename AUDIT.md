# Nook Market — Audit

**Date:** 2026-11-27 (Asia/Dhaka)
**Scope:** Read-only audit of `~/workspace/nook`. No code was edited, the server was not stopped, nothing was pushed (no git repo exists here).
**Server:** `node server.mjs` on port 3000, PID 2070 at audit time, kept alive by cron `nook-live-watchdog` every 2 min (`watchdog.sh`). Verified live via curl (see §7).
**Method:** Read every source file listed in the task, plus `watchdog.sh`; verified routes/assets with curl. No live-browser rendering was done in this audit, so visual-only claims (e.g. the previously noted blue dash on a couple of product images) are **not** re-verified here.

---

## 1. Architecture at a glance

| Layer | Detail |
|---|---|
| Server | `server.mjs` — bare `node:http` static file server, binds `127.0.0.1:3000` only. GET/HEAD only (other methods → 405). No API, no backend, no database, no auth, no sessions. |
| Frontend | Two HTML entry points (`public/index.html`, `public/commerce.html`) + ES modules under `public/market-assets/`. All state in `localStorage` (keys prefixed `nook-market-`). |
| Legacy / orphan | `public/app.js` (398 lines) + `public/styles.css` (941 lines) — an earlier 7-product home-concept (furniture/lighting/textiles/tableware). **Neither file is referenced by any HTML file** (0 matches in `index.html` / `commerce.html`). Dead code; see §5.1. |
| Package | `package.json` — `nook-storefront@1.0.0`, private, Node ≥ 18, scripts `start` / `check` only. No dependencies. |

---

## 2. Pages / routes

There are only **two real URLs**. Everything else is a client-side `?view=` on `commerce.html` or query params on `/`.

### 2.1 Homepage — `/` (`public/index.html`, rendered by `public/market-assets/market.js`)

- **Header** (`storefront.js: storefrontHeader`): logo `nook.`, "Deliver to" city button, search box + department dropdown (all 46 departments), language toggle EN/বাংলা, Account & Lists, Returns & Orders, Cart button with count.
- **Nav row:** "All Categories" pill (opens AliExpress-style mega menu), SuperDeals, Nook Business, Women / Men / Tech / Home / Beauty, "More" dropdown, "Sell on Nook".
- **Mega menu** (`storefront.js: buildMegaMenu`): left list = 46 departments in AliExpress order (measured live 2026-11-27, comment at `storefront.js`), right flyout = that department's subcategories (real data from `taxonomy.js`) + "Top picks" (up to 4 real products from the catalogue, best discount first; departments with no products show no picks section).
- **Deals carousel:** 5 campaign cards (`market.js` `campaigns`): Sneaker deals, Shop electronics, Make it a gift, Home & kitchen, Fashion on sale. Auto-rotating track (duplicated groups), Next button, Pause/Resume rotation button (hidden under `prefers-reduced-motion`). **There is no deals countdown/timer anywhere in the codebase** (grep for countdown/timer finds only toast timers).
- **Department tiles:** 4 tiles (electronics, home, shoes/apparel, accessories & beauty), each with 4 product links.
- **Catalogue ("Discover products"):** product grid, sort dropdown (Featured / Price low→high / high→low / Biggest discount / Avg. review / Newest / Best sellers), filter chips (All / On sale / Footwear / Accessories / Women / Men / Tech / Home / Beauty), facet sidebar (department, brand, seller, rating, min/max price, On sale, In stock), Retail/Wholesale toggle, result count, pagination (18 per page, `discovery.js: size = 18`).
- **Dialogs (modal `<dialog id="panel">`):** cart, saved products, orders shortcut, account shortcut.
- **Footer:** Customer Service, Buyer Protection, Sell on Nook.
- **Behaviour when browsing:** as soon as any query/category/sort/filter/page is active, the deals carousel and department tiles are hidden (`market.js: render()` — `isBrowse`).

### 2.2 Commerce shell — `/commerce.html?view=…` (rendered by `public/market-assets/suite.js`, `pages` map)

All views are client-rendered into `#suite-main`. Unknown `?view=` values render an in-page "Page not found" empty state **but still return HTTP 200** (the server only serves the static shell).

| `?view=` | Page | Contents |
|---|---|---|
| *(none / default)* | All categories | Searchable directory of all 46 departments + subcategories, each with a catalogue-item count ("N demo items" or "Browse department"). |
| `product&id=…` | Product detail | Gallery (see §5.4), price + discount badge, variant/size picker, Retail/Wholesale toggle, quantity, Add to cart / Buy now, Request a quote / sample, delivery estimate, returns & protection links, sold-by + Contact supplier, tabs: Overview / Specifications / Shipping & returns / Reviews / Q&A / Supplier / Wholesale pricing, "You may also like" (same category, up to 6). Missing/unknown id, or an unpublished seller draft, → "Product not found" empty state. |
| `cart` | Shopping cart | Line items with qty inputs (1–99), remove, subtotal, "Proceed to checkout". Note "No live payment is collected." |
| `checkout` (+ `?id=&buy=now&qty=&variant=` for Buy now) | Checkout | Shipping form (recipient, city, address, payment: COD demo / Card simulation / Mobile wallet simulation), order summary, live shipping/total recalculation, promo-code form. Placing an order writes a local order and redirects to `?view=orders`. Empty cart → "No items to check out". Over-stock/unavailable → blocking empty state. |
| `orders` (+ `?tab=returns`) | Orders & returns | List of locally placed demo orders (id, city, payment, items, total, status badge), Track order (timeline modal), Request a return (reason select). Returns tab lists return requests + seller notes. Empty states when none exist. |
| `account` (+ `?tab=overview\|saved\|profile\|messages\|coupons\|recent`) | Account center | Overview tiles (Orders, Wishlist, Sourcing requests, Messages, Coupons, Delivery profile); Wishlist (saved products); Profile (display name + preferred city, local only — **no login/signup exists**); Messages (local supplier-message drafts); Coupons (tells the user to use `NOOK10`); Recently viewed (last 12 product pages, written on every product view). |
| `compare` | Compare products | Up to 4 products side by side (price, offer, category, seller, variants, bulk price at 50 units), remove buttons. |
| `categories` | (same as default) | See above. |
| `global` | Global shopping | Products with discount ≥ 20%, category filter, banner "international delivery options in the demo catalogue". |
| `wholesale` | Wholesale marketplace | All products with bulk per-unit pricing (MOQ 20), category filter, RFQ CTA. |
| `suppliers` (+ `?q=&city=&compare=1`) | Supplier directory | 3 stores (see §4), search by name/specialty/city, city filter, "Add to compare" toggles, supplier comparison table (specialty, location, since, response time, product count, RFQ link). |
| `store&id=…` | Storefront | Banner (name, headline if set by seller, focus, city), Contact supplier / Request a quote, tabs: All products / Company profile / Shipping & policies. Unknown id → "Supplier not found". |
| `rfq` (+ `?kind=samples`, `?supplier=…`) | Request for quotation | New-request form (product, supplier, quantity ≥ 20, destination, requirements; note "This saves a request locally. No supplier receives it."), list of saved requests with status badge, View offer / Accept / Decline when a seller has made an offer. Samples tab = same form with quantity ≥ 1. |
| `samples` | Sample center | First 12 products with bulk pricing, link to "My sample requests". |
| `trade` | Trade services | 3 static step cards (Source & negotiate / Samples & inspection / Logistics & protection) linking to suppliers / samples / protection. |
| `help` | Help center | 4 FAQ `<details>` (track order, contact supplier, buy in bulk, returns). Static text only. |
| `protection` | Buyer protection | 3 FAQ `<details>` (shipping & delivery, returns & refunds, payments & disputes). Explicitly says dispute support / payment protection / refunds "require integration with a live store". |
| `seller` (+ `?tab=…`, `?adminq=…`) | Seller Center | See §3.7 — 24 tabs. |

### 2.3 URL params on `/` (homepage search state, `discovery.js: searchState`)

`q` (≤140 chars), `department` (46 ids + `deals`), `sub` (must be a real subcategory of that department), `sort`, `feed=best|new`, `min`/`max`, `rating` (4 or 5 only), `brand`, `seller`, `mode=bulk`, `deals=1`, `stock=1`, `page`. Invalid values fall back silently (unknown department → `all`, unknown sort → `featured`).

---

## 3. Feature-by-feature status

### 3.1 Search, filters, sort, pagination — WORKING (client-side, demo data)

- Search matches tokens (AND) against product name + seller name + category, plus a `headphones` alias for the sleep headband (`discovery.js: findResults`). Header search + department dropdown work; search state is URL-shareable and survives back/forward (`popstate`).
- Filters: department, brand (13 hardcoded brands, `discovery.js`), seller (3 stores), rating 4+/5, min/max price (auto-swapped if reversed), On sale, In stock. Clear button resets filters but keeps query/category (`market.js`).
- Sort: 7 options, all implemented (`discovery.js: comparators`; "newest" just reverses catalogue order — there is no date field on any product).
- Pagination: 18/page → 42 products = 3 pages; prev/next + numbered links, SPA-style (no reload).
- **Limits:** only 7 of 46 departments have any products (see §4), so most department/subcategory clicks return "0 results". Subcategory matching is a name-regex with a 16-entry alias table (`discovery.js: aliases`) — e.g. "Boots", "Laptops", "Sarees & Kurtas"→`sari|kurta` mostly match nothing.

### 3.2 Deals — WORKING as a showcase, MOCK as commerce

- 5 campaign cards + "On sale" filter (`department=deals` = discount ≥ 25%, 16 of 42 products). Carousel rotates, Next/Pause/Resume work.
- **No countdown timer, no deal expiry, no stock-limited deal logic.** Discounts are static fields in `catalog.js`.

### 3.3 Cart / bag — WORKING (local only)

- Add from grid, product page, Buy-now flow; quantity +/−, 1–99 cap ("Maximum quantity reached" at 99), per-variant cart keys (`id` or `id:variantIndex`), subtotal, persists in `localStorage` (`nook-market-cart`). Cart count badge updates. Cart dialog on homepage + full cart page.
- **Mock:** no server, no sync across devices/browsers; clearing browser data empties it.

### 3.4 Saved / wishlist — WORKING (local only)

- Heart toggle on grid cards and product page; saved dialog on homepage; Wishlist tab in Account. Persists in `localStorage` (`nook-market-saved`). No sharing, no account.

### 3.5 Product detail — WORKING, with mocked content

- Variants: footwear → EU 39–43; women's/men's clothing (except saris) → S/M/L/XL; everything else → "As pictured" (`suite-data.js: variantsFor`). Variant selection changes the cart key.
- Reviews tab: **3 hardcoded sample reviews shared identically by every catalogue product** (`suite-data.js: reviews` — "Sample reviewer 1/2/3"); rating shown is a deterministic pseudo-rating `4.2 + (last-2-digits-of-id % 9)/10` (`discovery.js: ratingFor`, range 4.2–5.0), labelled "Sample rating" on the homepage. Users can write a review stored locally (name "Local reviewer") and filter by star rating.
- Q&A tab: 1 hardcoded sample Q&A + locally saved questions ("Saved locally · Awaiting a response in a connected store").
- "You may also like": real same-category products.
- **Fake gallery (§5.4):** two thumbnails show the *same* image; the second just applies a CSS zoom class. Zoom modal shows the same single image enlarged.
- Specifications/shipping tabs are generated from the product record + static text (delivery 2–4 days Dhaka, fee from ৳60, "Example 7-day return window").

### 3.6 Checkout, orders, tracking, returns, coupons — WORKING AS A LOCAL DEMO, NO REAL TRANSACTION

- Checkout validates stock (blocks if unavailable or qty > pseudo-stock, `suite.js: checkoutStockIssue`), computes shipping (Dhaka ৳60 / elsewhere ৳120, `suite.js: shipping`), writes an order (`NK-…` id, `localStorage` `nook-market-orders`), clears the cart (except Buy-now direct orders), redirects to Orders.
- Promo codes: `NOOK10` = 10% off, cap ৳500 (`suite-data.js: promoFor`); seller-created discount codes also work if active (`seller.js: discounts` tab). Invalid code → "Code not found. Try NOOK10."; below-minimum → message with required subtotal.
- Orders page: lists local orders; **Track order** shows a 4-step timeline (Order placed → Processing → Shipped → Delivered) whose current step comes from the seller-side status the user sets themselves in Seller Center (`suite.js: track` handler; default "Order placed"). It is not connected to any carrier.
- Returns: buyer requests a return (reason select) → stored locally; seller approves/declines/receives it in Seller Center; buyer sees the status + seller note. State machine enforced (`seller.js: returnTransitions`).
- **Mock/broken-by-design:** no payment is taken (all three methods are labelled demo/simulation), no email/SMS confirmation, no address validation beyond HTML `required`, no real fulfilment.

### 3.7 Seller Center — WORKING AS A LOCAL DEMO WORKSPACE (24 tabs)

`commerce.html?view=seller` (`seller.js: sellerPage`, `groups`). All data in `localStorage` (`nook-market-seller-*`, `orders`, `quotes`, `returns`). No login — anyone opening the page is the seller of "Urban Thread Co.".

| Group | Tabs | Status |
|---|---|---|
| Store operations | Overview (sales/orders/products/quotes metrics + 7-day order-activity chart + recent orders), Orders (fulfilment queue, search + status filter, Manage → set Unfulfilled/Processing/Shipped/Delivered), Abandoned checkouts (shows only the *latest* checkout preview), Draft orders, Returns (review/approve/decline/receive), Products (list all 42 catalogue + own listings; Add/Edit own products), Collections, Inventory (adjust available units per product), Customers | All functional locally. Draft orders / Collections / Customers / Marketing / Content / Markets / POS / Apps / Settings / Shipping / Payments / Staff / Domains are **generic local record forms** (name + a few fields, stored in `localStorage`, no downstream effect anywhere). |
| Growth | Analytics (same metrics + chart as Overview), Marketing, Discounts (**functional:** creates promo codes usable at real checkout), Content, Markets | Discounts works end-to-end; the rest are record forms. |
| Sales channels | Online Store (**functional:** edits Urban Thread Co.'s storefront name/headline/description, reflected on the store page), Point of Sale, Wholesale & B2B (quote inbox — view requests, send an offer with unit price/qty/lead time/notes; buyer can accept/decline), Apps | Online Store + B2B quote inbox work; POS/Apps are record forms. |
| Business settings | Finances (metrics + order table; text states "No real payouts or payment records exist"), Settings (singleton store record), Shipping & delivery, Payments ("No provider is connected to this demo"), Users & permissions ("This preview does not send invitations"), Domains ("DNS is not changed") | Record forms only, with honest demo disclaimers. |

- Seller product creation: name, department (any of 46), price, description, units, photo **reused from an existing catalogue product only (no upload)**, Draft/Published. Published listings appear in the homepage catalogue and product pages (marked "New listing", no sample rating); drafts are hidden from shoppers but listed in Seller Center. Unpublished/draft product URLs show "Product not found".
- Seller Center search (`?adminq=`) searches nav, products, orders, quotes (first 30 matches).

### 3.8 Help / Buyer Protection — MOCK (static FAQ text)

- Both pages are 3–4 hardcoded FAQ `<details>` blocks (`suite.js: supportPage`). No search, no contact form, no ticket system, no live chat. "Contact a supplier" only saves a local message draft.

### 3.9 Compare — WORKING (local)

- Products: up to 4, stored in `localStorage`; comparison table works. Suppliers: toggle up to all 3 stores, comparison table works. No cap enforced on supplier compare (only 3 stores exist, so unreachable).

### 3.10 Language / location — WORKING (partial translation)

- EN/বাংলা toggle in the header (`store-language.js`): persists in `localStorage`, reloads the page, sets `<html lang>`. UI chrome, sort options, filters, department names (46 Bangla labels), cities, and many buttons are translated. **Gaps:** product names, descriptions, reviews, FAQ content, Seller Center, and most commerce-page copy stay in English (the `label()` helper falls back to the English string when no Bangla entry exists). Numbers use `bn-BD` formatting in Bangla mode.
- Delivery location: 5 cities (Dhaka, Chattogram, Sylhet, Rajshahi, Other district); persists, updates header label, PDP shipping estimate, and checkout city default. No district-level granularity, no delivery-date calculation beyond the static "2–4 days / 3–6 days" text.

### 3.11 Account — MOCK (no identity)

- No sign-in, sign-up, password, or email. "Profile" is just a display name + city stored locally. Orders/wishlist/recent/messages are all device-local. Nothing is shared with a seller or another device.

### 3.12 Wholesale / B2B — WORKING AS A LOCAL DEMO

- Bulk pricing tiers: 20–49 units ×0.82, 50–99 ×0.73, 100+ ×0.66 (`suite-data.js: bulkUnitPrice`). Retail/Wholesale toggle on homepage and PDP; wholesale product pages default qty 20 (max 9999). RFQ form → local request → seller quote inbox → offer → buyer accept/decline. Sample requests (qty ≥ 1) use the same pipeline. **No supplier ever receives anything; no email, no real negotiation.**

### 3.13 Reviews / Q&A — MOCK content, WORKING local submission

- See §3.5. Sample reviews are identical across products; "Best sellers" sort uses pseudo-sales `30 + (id-number % 300)` (`discovery.js: salesFor`); stock is pseudo-stock `32` except ids ending in a multiple of 8 → `0` (`discovery.js: stockFor`), overridable per product from Seller Center inventory.

### 3.14 Legacy home concept (`app.js` + `styles.css`) — DEAD / BROKEN IF LOADED

- Not loaded by any page (see §1). If it were loaded it would crash immediately: it writes to `#collection-grid`, `#product-filters`, `#product-sort`, `#bag-count`, none of which exist in `index.html`, and `showPanel()` calls `panel.querySelector(".panel-header button")` while the dialog header uses class `panel-head` (`app.js`, `index.html`). Its 7-product catalogue (chair, lamp, throw, mug, stool, pendant, bowl) and its 13 images in `public/images/` are unreferenced by the live site.

---

## 4. Data inventory

| Dataset | Count | Source file | Notes |
|---|---|---|---|
| Catalogue products | **42** | `public/market-assets/catalog.js` | Fields: `id`, `category`, `name`, `original`, `price`, `discount`, `width`, `height`. No description, SKU beyond id, brand (parsed from name), dates, or real stock. Prices ৳553–৳7,642, all discounted 15–40%. |
| Products by category | footwear 7, accessories 9, women 6, men 6, home 6, beauty 5, tech 3 | `catalog.js` | Only 7 of 46 departments have products. |
| Departments | **46** | `public/market-assets/taxonomy.js` | AliExpress-ordered in the mega menu (`storefront.js: aliExpressOrder`). |
| Subcategories | **256** | `taxonomy.js` | 3–10 per department. Most match zero products (name-regex filter, §3.1). |
| Departments with 0 products | **39** | derived | girls, boys, luggage, phones, computers, furniture, lighting, appliances, health, sports, automotive, tools, industrial, baby, toys, pets, garden, grocery, office, crafts, books, kindle, music, movies, prime, gaming, software, gift, collectibles, security, weddings, hair, business, fabric, digital, food-service, equipment, renewable, wholesale-packaging. |
| Stores / sellers | **3** | `suite-data.js: baseStores` | Urban Thread Co. (Dhaka, fashion & footwear, since 2018), Forma Supply (Chattogram, accessories & beauty, since 2020), Common Goods Studio (Dhaka, tech & home, since 2019). Seller attribution is by category (`storeFor`), not per product. A 4th "seller" is the visitor themselves: Seller Center edits Urban Thread Co. |
| Reviews | **3 hardcoded samples** (shared by all products) + user-added local reviews | `suite-data.js: reviews` | "Sample reviewer 1/2/3". No per-product review data. |
| Brands (filter list) | **13** | `discovery.js: brands` | Adidas, Baggit, Casio, Colorbar, DKNY, Fabindia, Fossil, Gas, Kiara, Nike, Puma, Skagen, Vans. |
| Deal campaign cards | **5** | `market.js: campaigns` | No countdown/expiry. |
| Deal images | 5 (`*-deal.webp` crops) | `public/market-assets/products/` | f17429, f20099, f47359, f9204, s75. |
| Product images | **47 files** in `public/market-assets/products/` | — | 42 product images + 5 `-deal` crops. Every catalogue id has its image; no missing, no extras. All WebP, Hugging Face sources per `PHOTO-SOURCES.md` (benitomartin/fashion-product-images-small-384x512, Shopify/product-catalogue). |
| Legacy images | **13 files** in `public/images/` | — | hero, chair, lamp, throw, mug, stool, pendant, bowl, furniture, lighting, tableware, textiles, edit. **All 13 unreferenced** by any live HTML/JS/CSS (only `app.js`/`styles.css` use them). |
| Fonts | 3 woff2 (Jakarta, Bricolage Grotesque, DM Sans, Instrument Serif — 4 files in `public/fonts/` + `public/market-assets/`) | — | DM Sans / Instrument Serif in `public/fonts/` are only used by the orphan `styles.css`; live site uses Jakarta (+ Bricolage). |
| Icons | Phosphor set, base64 data-URIs | `public/market-assets/icons.js` | ~21 icons. |
| Total files served | 86 under `public/` | — | |
| Seller Center tabs | **24** | `seller.js: groups` | 4 groups (see §3.7). |

---

## 5. Missing / broken / placeholder — specific items

### 5.1 Dead code

1. **`public/app.js` + `public/styles.css` are orphaned** — 0 references from any HTML/JS. The live site never loads them. `app.js` would throw on load (missing `#collection-grid`, `#product-filters`, `#product-sort`, `#bag-count`; `.panel-header` vs actual `.panel-head`). Recommend deletion or an explicit "legacy" note.
2. **`public/images/` — all 13 images unreferenced** (see §4). `hero.webp`, `edit.webp` etc. are served but never requested by the live site.
3. **`public/fonts/dm-sans.woff2`, `instrument.woff2`** — only referenced by orphan `styles.css`.

### 5.2 Missing assets / server gaps (`server.mjs`)

4. **No `favicon.ico`** — `/favicon.ico` → **404** (browser requests it on every load; shows as a failed request in devtools). No `<link rel="icon">` in either HTML file.
5. **No `robots.txt`, no sitemap** — both 404. `commerce.html` has no meta description; neither page has Open Graph / Twitter tags.
6. **MIME allowlist is only `.html .css .js .webp .woff2`** (`server.mjs` mime map) — the shipped license files **404**: `/market-assets/LICENSE-Phosphor.txt`, `/market-assets/OFL-*.txt`, `/fonts/OFL-*.txt`. Also `.png/.jpg/.svg/.json` would 404 if ever referenced.
7. **Unknown paths return plain-text `Not found` with no HTML 404 page** (`server.mjs` catch-all); unknown `?view=` returns HTTP 200 with an in-page "Page not found" (`suite.js: paint()` fallback).
8. **Server binds `127.0.0.1` only** — not directly reachable from outside the VM; any public link depends on an external tunnel/proxy. No gzip/compression, `Cache-Control: no-cache` on everything.
9. **Non-GET/HEAD → 405** (correct, but means no form POST ever reaches a server — all forms are JS-intercepted localStorage writes).

### 5.3 Catalogue / content gaps

10. **39 of 46 departments have zero products** (§4) — their mega-menu flyouts, category pages, and subcategory links lead to empty "0 results" pages. The "All categories" directory labels them only as "Browse department".
11. **256 subcategories, mostly unmatchable** — subcategory filtering is a product-name regex, so e.g. "Boots", "Laptops", "Ceiling Lights" return nothing even though the subcategory exists in the taxonomy.
12. **No product descriptions** in `catalog.js` — PDP "Product details" falls back to the generic line "Compare delivery, returns and bulk options." (`suite.js: productPage`).
13. **No "Newest arrivals" data** — sort `new` just reverses catalogue order; no date/created field exists.
14. **Ratings, best-seller ranks, and stock are pseudo-data** derived from product-id digits (`discovery.js: ratingFor`, `salesFor`, `stockFor`) — e.g. every product whose id ends in a multiple of 8 shows as out of stock ("Check availability" instead of Add to cart).
15. **Reviews are 3 identical samples for every product** (§3.5); there is no per-product review, photo review, or verified-purchase concept.

### 5.4 Product-page placeholders

16. **Gallery is fake:** two thumbnails render the same single image; the second only adds a CSS zoom class (`suite.js: productPage`, `data-do="gallery"` handler toggles `photo-inset`). No alternate angles exist.
17. **Seller listings without a photo show "Image unavailable"** (`suite-data.js: productImage`) — seller product creation can only reuse an existing catalogue photo or have none; there is no image upload.
18. **"Contact supplier" never contacts anyone** — saves a local draft shown under Account → Messages with badge "Local draft" (`suite.js: showForm("message")`).
19. **Q&A answers for user questions** are the static line "Saved locally · Awaiting a response in a connected store."

### 5.5 Checkout / commerce placeholders

20. **No payment, no real order fulfilment, no notifications** — stated on the site itself: footer "Interactive demo · No live transactions" (`commerce.html`), checkout note "This stores the demo order locally and makes no payment" (`suite.js: checkoutPage`), protection page "Dispute support, payment protection, and refunds require integration with a live store."
21. **No user accounts / auth** — anyone can open Seller Center and act as the seller; orders, wishlist, and seller data are per-browser only.
22. **Tracking is self-reported** — the timeline's current step is whatever status was set in Seller Center (or "Order placed" by default); no carrier, no tracking number.
23. **Abandoned checkouts shows only the single latest checkout preview** (`seller.js: abandonedPage`); earlier abandoned checkouts are overwritten, and the preview is cleared when its order is placed.
24. **Help / Buyer Protection are static FAQs** — no search, tickets, or contact channel.
25. **Coupons page just advertises `NOOK10`** — no per-user coupon wallet; seller discounts are the only other source.

### 5.6 Translation gaps

26. Bangla covers chrome/filters/departments, but product names, descriptions, reviews, FAQs, Seller Center, and most commerce copy remain English (`store-language.js: label()` falls back to the English string).

### 5.7 QA artefacts referenced but gone

27. `design-qa.md` cites screenshots under `/tmp/` (`tester-sketch-desktop.png`, `tester-sketch-mobile.png`, `tester-sketch-comparison.png`, `codex-clipboard-CUMzIW.png`) — **none exist in `/tmp` anymore**, so the "final result: passed" QA claim cannot be re-checked from the files. (The QA text itself records the checks that were run: 42 cards, 5 offers, search/sort/saved/cart, keyboard dismissal, no browser exceptions.)
28. **Previously noted, not re-verified in this audit:** a small blue dash artefact at the top-left edge of a couple of product images (deal card / Headphones tile). No browser rendering was performed here, so this remains an open visual item, not confirmed or fixed.

### 5.8 Minor / cosmetic

29. `index.html` footer and `commerce.html` footer differ slightly (Customer Service / Help center wording); trivial.
30. `suite.js` writes "recent" history on every product view with no "clear history" control.
31. The homepage "More" nav menu duplicates links already in the main nav (Today's Deals, Best Sellers, etc.) — by design, but the `nav` array in `storefront.js` includes items ("Global Shopping", "Trade Services", "Compare") only reachable via that dropdown.

---

## 6. Summary table

| Feature | Status |
|---|---|
| Homepage (deals, tiles, catalogue) | Working |
| Mega menu / All Categories (46 depts, 256 subcats) | Working (navigation); Mock content — 39 depts empty |
| Search (header + URL state) | Working |
| Filters (dept/brand/seller/rating/price/sale/stock) | Working |
| Sort (7 options) | Working ("Newest" is just reversed order — mock) |
| Pagination (18/page) | Working |
| Deals carousel (5 campaigns) | Working; no countdown — missing |
| Deals countdown / expiry | Missing |
| Product detail page | Working (fake 2-thumb gallery — mock) |
| Variants / sizes | Working |
| Reviews | Mock (3 identical samples for all products); local write works |
| Q&A | Mock (1 sample + local questions, no answers) |
| Ratings / best-sellers / stock | Mock (pseudo-data from product-id digits) |
| Cart (add, qty 1–99, subtotal, persist) | Working (local only) |
| Saved / wishlist | Working (local only) |
| Compare products (≤4) / suppliers | Working (local only) |
| Checkout (form, shipping calc, promo) | Working as local demo; no payment — mock |
| Promo codes (`NOOK10`, seller codes) | Working (local) |
| Orders list | Working (local demo orders only) |
| Order tracking | Mock (self-set status timeline, no carrier) |
| Returns (request + seller review) | Working as local demo flow |
| Account (overview/wishlist/profile/messages/coupons/recent) | Mock (no login; all local) |
| Help center / Buyer protection | Mock (static FAQs) |
| Wholesale / bulk pricing tiers | Working (local demo) |
| RFQ / sample requests + seller offers | Working as local demo (nobody receives them) |
| Suppliers directory + compare | Working (3 stores, local) |
| Storefront pages (3 stores) | Working |
| Seller Center (24 tabs) | Working as local demo; ~half the tabs are record-only forms |
| Seller discounts → checkout | Working (local) |
| Seller Online Store editing | Working (local, reflected on store page) |
| Language EN/বাংলা | Working (partial — commerce/Seller Center largely English) |
| Delivery location (5 cities) | Working |
| Favicon / robots.txt / sitemap | Missing (404) |
| License .txt files | Broken (404 — server MIME allowlist) |
| 404 page | Missing (plain-text "Not found"; unknown view → HTTP 200) |
| Legacy `app.js` / `styles.css` + `public/images/` (13 files) | Broken/orphaned (unreferenced; `app.js` would crash if loaded) |
| Real payments, auth, backend, email, carrier tracking | Missing (by design — static demo, no backend) |

---

## 7. Live verification (curl, 2026-11-27 ~23:4x Dhaka)

Server up: `node server.mjs`, PID 2070, answering on `http://localhost:3000/`.

| URL | HTTP |
|---|---|
| `/` | 200 (4,070 B) |
| `/commerce.html`, `?view=help`, `?view=protection`, `?view=seller` | 200 |
| `/commerce.html?view=` categories / product / global / wholesale / suppliers / samples / trade / store / rfq / cart / checkout / orders / account / compare / help / protection / seller | 200 each |
| `/commerce.html?view=bogus` | 200 (in-page "Page not found" — see §5.2.7) |
| `/app.js`, `/styles.css`, `/market-assets/market.js`, `suite.js`, `storefront.js`, `catalog.js`, `discovery.js`, `seller.js`, `suite-data.js`, `taxonomy.js`, `icons.js`, `store-language.js` | 200 each |
| `/market-assets/market.css`, `suite.css`, `storefront.css` | 200 each |
| `/market-assets/jakarta.woff2`, `bricolage-grotesque.woff2`, `/fonts/dm-sans.woff2`, `instrument.woff2` | 200 each |
| `/images/hero.webp`, `/market-assets/products/f9204.webp`, `f9204-deal.webp`, `s75.webp` | 200 each |
| `/favicon.ico`, `/robots.txt` | **404** |
| `/market-assets/LICENSE-Phosphor.txt`, `/market-assets/OFL-Bricolage-Grotesque.txt`, `/fonts/OFL-DM-Sans.txt` | **404** |
| `/nonexistent.js`, `/nope`, `/../etc/passwd` (traversal attempt) | **404** |
| `POST /` | **405** |

Syntax check passed: `node --check` on `server.mjs`, `public/app.js`, and all 10 `public/market-assets/*.js` files — no syntax errors.

**Bottom line:** the site is a complete, working **front-end-only demo marketplace** — search, filters, cart, checkout, orders, returns, wholesale/RFQ, and a 24-tab Seller Center all function against `localStorage`. What is *not* real: payments, accounts, email, suppliers, tracking, reviews/ratings/stock (pseudo-data), and content depth (39 of 46 departments empty, 3 identical sample reviews, fake gallery). The concrete defects to fix first are the orphaned legacy files (`app.js`, `styles.css`, 13 unused images), the missing favicon/robots/sitemap, the `.txt` 404s from the server MIME allowlist, and the empty-department catalogue gap.
