# Nook Market — Amazon + AliExpress Feature Map

- **Date:** 2026-11-27; corrected 2026-11-28 (07:14 Dhaka) after the perfection pass + 10+10 scan — 22 rows that were already built are now marked exists/partial, so the map no longer lists them as missing
- **Purpose:** Definitive feature inventory for the Nook upgrade. Every feature Amazon or AliExpress has, mapped against what Nook already has, so the build coordinator can close every gap.
- **Method:** Nook status verified by reading the repo (`public/index.html`, `public/commerce.html`, `public/app.js`, `public/market-assets/*.js` — market.js, catalog.js, discovery.js, seller.js, suite.js, suite-data.js, storefront.js, taxonomy.js). Platform features from (a) the parent's live AliExpress homepage audit of 2026-11-27 23:42 Dhaka (no bot block, EN/BDT render), (b) public web research: AliExpress Seller Workbench manual, DS Center guides (2026), Amazon Seller Central guides (Jungle Scout / Printify / Novadata 2026), Amazon/AliExpress buyer guides (MakeUseOf, Brand Buyers Guide, IdealOnlineBusiness, DealNews).
- **Caveat:** Amazon.com itself is bot-blocked for live inspection (parent's browser task hit the robot check), so Amazon rows rest on public guides, not a live render. AliExpress inner pages (product, search, deals, store, cart, seller) were being live-inspected in parallel — this map should be cross-checked against those reports when they arrive.
- **Rules for the build:** Frontend only, AliExpress theme (white #FFFFFF, near-black #191919/#181818, sale red #F00633, SuperDeals #FD384F, green #018942, pills, borderless white cards, black stars), Nook's own branding — never copy Amazon/AliExpress text, assets, logos or code. Demo/localStorage state like the existing site.
- **Status key:** `exists` = fully present in Nook · `partial` = present but thinner than the platform's version · `missing` = not in Nook.

## Summary

| Area | Features mapped | Exists | Partial | Missing |
|---|---|---|---|---|
| A. Homepage & navigation | 18 | 8 | 6 | 4 |
| B. Search & discovery | 13 | 10 | 1 | 2 |
| C. Product page | 23 | 16 | 3 | 3 |
| D. Cart & checkout | 14 | 9 | 2 | 3 |
| E. Orders & after-sales | 11 | 4 | 3 | 4 |
| F. Deals & savings | 9 | 5 | 2 | 0 |
| G. Account | 12 | 6 | 5 | 1 |
| H. Trust, help & footer | 11 | 2 | 2 | 7 |
| I. Seller side | 30 | 20 | 6 | 4 |
| **Total** | **141** | **80** | **30** | **31** |

## A. Homepage & navigation

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| A1 | Logo linking home | Both | Header top-left | exists | — |
| A2 | Search bar (large, central) | Both | Header centre | exists | — |
| A3 | Search scoped by department/category dropdown | Amazon | Left of search bar ("All" / department) | partial | Nook search has no department scope; add dept selector to search |
| A4 | Search suggestions / autocomplete dropdown | Both | Typing in search | missing | Add suggestion dropdown from catalogue names + departments |
| A5 | Search by image (camera icon in search) | Both | In search bar | missing | Add button (upload → match by name/keywords demo; no real image recognition) |
| A6 | Deliver-to / location selector in header | Amazon | Header, under logo | partial | Nook has delivery-city picker on PDP/checkout only; add header city picker wired to same state |
| A7 | Language / currency selector (EN/BDT, flag) | AliExpress | Header right | partial | Nook has EN/BN toggle (`store-language.js`); add currency display (BDT only, no conversion) + country label |
| A8 | Account hover dropdown menu (Orders, Coins, Coupons, Wish List, Settings…) | Both | Header account button hover | partial | Nook has account link only; add hover dropdown with the account tabs |
| A9 | Cart icon with item count badge | Both | Header right | exists | — |
| A10 | "All Categories" mega-menu (25 top cats, flyout subcats + brands) | AliExpress | Top nav, 251×38 pill | exists | 46 depts / 256 subcats, AliExpress-style (built 2026-11-27) |
| A11 | Top nav category links + "More" overflow dropdown | AliExpress | Second header row | exists | — |
| A12 | Hamburger "All" departments drawer | Amazon | Header left | partial | Covered by AE mega-menu (theme choice); no Amazon-style drawer — acceptable, note only |
| A13 | Rotating hero banner with sale + coupon tiles | AliExpress | Below header (Black Friday hero, coupon codes) | exists | Hero coupon code tiles built 2026-11-27 (market.js G6); rotating hero still not built |
| A14 | Sale countdown timer | Both | Hero / Lightning Deals | missing | Add countdown to deals hero (ends at a fixed demo date) |
| A15 | "Today's Deals" section | Both | Homepage | exists | — |
| A16 | Lightning Deals / Flash Deals (time-limited, claimed-% bar) | Both | Deals page | partial | Nook labels deals "lightning" but has no countdown and no claimed-stock bar; add both |
| A17 | SuperDeals section (up to 80% off carousel) | AliExpress | "Today's deals" row | exists | Dedicated SuperDeals view built 2026-11-27 (market.js G4: coupon carousel + Copy, deals carousel, category pills, "Only X left") |
| A18 | "More to love" infinite-scroll recommendation grid | AliExpress | Below deals, endless feed | missing | Add infinite-scroll grid (load more products as you scroll) |

## B. Search & discovery

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| B1 | Keyword search + results page with result count | Both | /search | exists | — |
| B2 | Price range filter (min/max) | Both | Left facets | exists | — |
| B3 | Brand filter | Both | Left facets | exists | — |
| B4 | Customer rating filter (4★ & up, 5★) | Both | Left facets | exists | — |
| B5 | In-stock filter | Both | Left facets | exists | — |
| B6 | Free-shipping filter | AliExpress | Search facets | missing | Add facet (flag products with free shipping) |
| B7 | Choice filter (Choice items only) | AliExpress | Search facets | exists | Nook Choice filter button built 2026-11-27 (market.js) |
| B8 | Filter by seller/store, colour, size, condition, material | Amazon | Left facets | partial | Deep attribute facets per browsed category built 2026-11-27 (GAPLIST 3C); store/condition facets not yet built |
| B9 | Sort: featured, price ↑↓, newest, rating, best-selling | Both | Results toolbar | exists | `discovery.js` sorts (featured/price/rating…); verify "sold" sort present |
| B10 | Pagination | Both | Results bottom | exists | — |
| B11 | Department/category filter on results | Both | Facets | exists | — |
| B12 | Recently viewed products | Both | Account + homepage | exists | Account "Recently viewed" tab |
| B13 | Related searches / "customers also searched" | Amazon | Results page | missing | Add related-search chips under results |

## C. Product page

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| C1 | Image gallery with thumbnails | Both | PDP left | exists | 2 thumbs (full + close-up) |
| C2 | Image zoom on hover/click | Both | Gallery | partial | `thumb-zoom` class exists; verify zoom works, else implement |
| C3 | Title, price, old price, discount % | Both | PDP buy box | exists | — |
| C4 | Star rating + review count + sold count | Both | Under title | exists | — |
| C5 | Variant selector (size / colour) | Both | Buy box | exists | — |
| C6 | Quantity selector with stock limit | Both | Buy box | exists | Capped at stock (`stockFor`) |
| C7 | Add to Cart / Buy Now buttons | Both | Buy box | exists | — |
| C8 | Delivery estimate by location + change location | Both | Buy box ("Delivery to …") | exists | City-based estimate |
| C9 | Shipping fee + returns info tab | Both | PDP tabs | exists | — |
| C10 | Specifications tab | Both | PDP tabs | exists | — |
| C11 | Reviews tab with rating filter + Write a review | Both | PDP tabs | partial | Sample reviews + local add exist; no photo/video reviews, no "helpful" votes (see C12–C13) |
| C12 | Photo / video reviews | Both | Reviews | missing | Allow photo attach on review (local demo) + show sample photo reviews |
| C13 | "Helpful" votes on reviews | Amazon | Reviews | missing | Add helpful button + count (localStorage) |
| C14 | Q&A section + Ask a question | Both | PDP tabs | partial | One static example Q&A + ask button; add real local Q&A list + submit |
| C15 | Store info on PDP: visit store, store rating, Follow store | AliExpress | PDP right / under buy box | exists | Store card with feedback %, followers, rating, Follow / Visit store / Message built 2026-11-27 (GAPLIST 3C) |
| C16 | Store coupons on PDP | AliExpress | PDP / store box | exists | Store coupons under price built 2026-11-27 (GAPLIST 3C) |
| C17 | Frequently Bought Together | Amazon | PDP below buy box | missing | Add bundle of 2–3 related products with combined price + Add all |
| C18 | Related products / Customers also bought | Both | PDP bottom | exists | "Customers also viewed" rail built (suite.js) |
| C19 | Compare product (side-by-side) | Amazon | PDP actions | exists | Comparison page (`compare` view) |
| C20 | Share / copy product link | Both | PDP actions | exists | Copy product link button |
| C21 | Save to wishlist from PDP | Both | PDP actions | exists | — |
| C22 | Bulk / wholesale purchase option + Request quote / sample | AliExpress/Alibaba | PDP purchase modes | exists | Bulk mode, RFQ, sample request |
| C23 | Product video | Amazon | Gallery | missing | Optional: allow video thumb if a product has one; low priority |

## D. Cart & checkout

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| D1 | Cart page: quantity edit, remove, subtotal | Both | /cart | exists | — |
| D2 | Save for Later (move out of cart) | Amazon | Cart | exists | Save-for-later built 2026-11-27 (perfection pass) |
| D3 | Free-shipping progress bar ("add ৳X more for free shipping") | Both | Cart | exists | Free-shipping bar (৳1,500) built 2026-11-27; checkout now honours it (scan fix) |
| D4 | Cart grouped by store/seller | AliExpress | Cart | exists | Store-grouped cart built 2026-11-27 (perfection pass) |
| D5 | Promo code / coupon apply at checkout | Both | Checkout | exists | NOOK10 (10% off, max ৳500) |
| D6 | Shipping address form at checkout | Both | Checkout | exists | — |
| D7 | Saved address book (multiple addresses, default) | Both | Account / checkout | partial | Saved Addresses tab built 2026-11-27 (suite.js) and default pre-fills checkout; no address picker at checkout yet (scan §4) |
| D8 | Saved payment methods | Both | Account / checkout | partial | Saved payment methods tab built 2026-11-27 (suite.js, demo, last-4 only); checkout still offers only the 3 demo methods (scan §4) |
| D9 | Payment options: COD, card, mobile wallet | Both | Checkout | exists | Simulated |
| D10 | Order summary (items, delivery, discount, total) | Both | Checkout sidebar | exists | — |
| D11 | Place order (demo order stored locally) | Both | Checkout | exists | — |
| D12 | Gift options / gift message at checkout | Amazon | Checkout | missing | Add "This order is a gift" + message field (only a "Make it a gift" deal tile exists) |
| D13 | Buy Again (reorder from order history) | Both | Orders / cart | missing | Add "Buy again" on past orders |
| D14 | Subscribe & Save (recurring delivery discount) | Amazon | PDP / cart | missing | Out of scope for a demo marketplace — note only, do not build unless asked |

## E. Orders & after-sales

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| E1 | Orders list page | Both | Account → My Orders | exists | — |
| E2 | Order tracking (status timeline) | Both | Order detail → Track | exists | Demo tracking |
| E3 | Cancel order | Both | Order detail | missing | Add cancel action for unshipped demo orders |
| E4 | Return request flow | Both | Orders → Return | exists | Return requests |
| E5 | Refund status tracking | Both | Orders / returns | partial | Refund mentioned in protection FAQ only; add refund status on return requests |
| E6 | Reorder from an order | Both | Order detail | missing | See D13 |
| E7 | Invoice / receipt download (demo) | Amazon | Order detail | missing | Add printable invoice view |
| E8 | Review a purchased product (from order) | Both | Order detail | partial | Write-a-review exists on PDP only; link it from delivered orders |
| E9 | Dispute centre / open a dispute | AliExpress | Account → Disputes | partial | Protection FAQ mentions disputes; no open-dispute form — add one |
| E10 | Buyer protection / A-to-Z Guarantee explainer page | Both | Help / footer | exists | Protection FAQ page |
| E11 | Order history export (CSV) | Amazon | Orders | missing | Add "Download order history (CSV)" |

## F. Deals & savings

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| F1 | Coupons centre (browse + clip coupons) | Both | Deals / account | exists | Coupons wallet built 2026-11-27 (suite.js): clip coupons, apply up to 3 stacked codes at checkout |
| F2 | Coupon codes on hero (e.g. "1,100৳ OFF orders 7,400৳+") | AliExpress | Hero tiles | exists | Hero coupon code tiles with Copy built 2026-11-27 (market.js G6) |
| F3 | Coins rewards + daily check-in | AliExpress | Account → My Coins | exists | Coins wallet + daily check-in built 2026-11-27 (suite.js: My Coins, +20 check-in, +10 daily visit, spend at checkout) |
| F4 | Welcome deal for new users | AliExpress | Homepage cards | missing | Add first-order welcome coupon/badge |
| F5 | Gift cards (buy / send) | Amazon | Footer / gift cards | missing | Only "Gift Cards & Gifts" exists as a department name; add gift-card product page |
| F6 | Seasonal sale event page (Black Friday / 11.11) | Both | Homepage takeover | partial | Deals section only; add event landing with countdown + themed deals |
| F7 | Choice programme: badge + free shipping + fast delivery | AliExpress | Cards, strip, filters | exists | Nook Choice badge + filter + strip built 2026-11-27 (market.js) |
| F8 | Bundle Deals ("3 from $2.99") | AliExpress | Today's deals | exists | Bundle deals carousel built 2026-11-27 (market.js SuperDeals view; bundle data on 30 products) |
| F9 | Clearance / Under-৳X deals section | Both | Deals | partial | Deals exist; add an under-price rail |

## G. Account

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| G1 | Account overview dashboard | Both | Account home | exists | Overview tab with shortcuts |
| G2 | Profile edit (name, city) | Both | Account → Profile | partial | Name + city only; add email/phone/avatar (demo) |
| G3 | Address book | Both | Account | partial | See D7 — Saved Addresses tab exists; no checkout picker yet |
| G4 | Payment methods management | Both | Account → Payment | partial | See D8 — Saved payment methods tab exists; checkout still 3 demo methods only |
| G5 | Wishlist page | Both | Account → Wishlist | exists | Saved products |
| G6 | Message centre (buyer ↔ seller) | Both | Account → Messages | partial | Local drafts to suppliers only; add seller replies (demo) + inbox list |
| G7 | Notifications centre | Both | Header bell | missing | Add notifications (order updates, price drops, coupons) |
| G8 | Settings (language, notifications, privacy) | Both | Account → Settings | partial | Language toggle only; add notification/privacy settings |
| G9 | My Coupons | AliExpress | Account menu | exists | Coupons wallet built 2026-11-27 (see F1) |
| G10 | My Coins | AliExpress | Account menu | exists | See F3 — My Coins + daily check-in built 2026-11-27 |
| G11 | Followed stores | AliExpress | Account | exists | Followed stores built 2026-11-27 (suite.js followed-stores, Follow on PDP store card) |
| G12 | Recently viewed | Both | Account | exists | — |

## H. Trust, help & footer

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| H1 | Help centre FAQ | Both | Footer / account | exists | Basic FAQ pages (help, protection) |
| H2 | Return & refund policy page | Both | Footer → Help | partial | FAQ entries only; build a full policy page |
| H3 | Disputes & Reports page | AliExpress | Footer → Help | partial | FAQ mention only; build page (see E9) |
| H4 | Report IPR infringement | AliExpress | Footer → Help | missing | Add report form/page |
| H5 | Terms of Use, Privacy Policy, Sitemap pages | Both | Footer legal bar | missing | Add all three pages (demo text, Nook's own) |
| H6 | Multi-language sites list | AliExpress | Footer | missing | Add language-sites footer row |
| H7 | "Stay connected" social links | AliExpress | Footer | missing | Add social links row |
| H8 | Affiliate programme page | Both | Footer → Collaborate | missing | Add affiliate info + signup (demo) |
| H9 | Sell on Nook / seller registration entry | Both | Footer / header | exists | Links to Seller Center |
| H10 | Rich footer (Customer service / Shopping with us / Collaborate / Pay with) | Both | Footer | missing | Nook footer has 3 links only; rebuild full multi-column footer |
| H11 | Trending searches list | AliExpress | Above footer | missing | Add trending-search chips with Show more |

## I. Seller side

| # | Feature | Platform | Where it lives there | Nook status | Build notes |
|---|---|---|---|---|---|
| I1 | Seller registration / onboarding flow | Both | "Sell on…" / Seller Log In | exists | 5-step seller registration built 2026-11-27 (Account → Store type → Agreement → Store info → Payout) |
| I2 | Seller dashboard overview (sales, traffic, conversion, tasks) | Both | Seller Center home | exists | Overview with trend + store tasks + recent orders |
| I3 | Product management (list / edit products) | Both | Seller Center → Products | exists | Products tab |
| I4 | Add new product form (title, images, price, variants, stock) | Both | Products → Add | partial | Products list exists; add-product form not verified — build if absent |
| I5 | Product diagnosis / opportunity products (fix listing issues, high-potential picks) | AliExpress | Workbench → Products | missing | Add diagnosis panel (missing image/description flags) |
| I6 | Bulk product operations (edit many at once) | AliExpress | Products | missing | Add bulk select + bulk price/stock edit |
| I7 | Inventory management (stock levels, low-stock alerts) | Both | Inventory | exists | Inventory tab |
| I8 | Order management + status filters | Both | Transactions/Orders | exists | Orders tab |
| I9 | Abandoned checkouts | Amazon/Shopify | Seller Center | exists | Abandoned tab |
| I10 | Draft orders | Both | Orders | exists | Drafts tab |
| I11 | Returns management (seller side) | Both | After-sales | exists | Returns tab |
| I12 | Dispute management (seller side) | AliExpress | After-sales → Disputes | exists | Returns & disputes tab built (seller.js §9, incl. buyer disputes) |
| I13 | Refund management (seller side) | AliExpress | After-sales | partial | Returns tab covers requests; add refund approve/decline + status |
| I14 | Customer messaging (seller inbox) | Both | Message Center | exists | Seller Messages inbox built (seller.js inboxThreads) |
| I15 | Marketing / promotions (storefront promo, campaigns) | Both | Marketing | exists | Marketing tab |
| I16 | Discounts / coupons creation (store coupons) | Both | Marketing → Discounts | exists | Discounts tab |
| I17 | Advertising / sponsored products campaign builder | Both | Advertising / Campaign Manager | partial | Marketing tab exists but no ad-campaign builder; add Sponsored Products campaign form (demo) |
| I18 | Affiliate programme management | AliExpress | Affiliate | exists | Affiliate & partners panel built (seller.js §20) |
| I19 | Storefront customisation (banner, layout, featured) | Both | Store → Online Store | exists | Online-store tab |
| I20 | Store analytics / Business Advisor (traffic, conversion, top products) | Both | Analytics | exists | Analytics tab |
| I21 | Sales / business reports + export | Amazon | Reports | partial | Analytics tab; add report export (CSV) |
| I22 | Funds / payouts / financial dashboard | Both | Funds / Finances | partial | Finances tab; add payout method + withdrawal (demo) |
| I23 | Account health / store compliance check | Both | Performance / Health Check | missing | Add health score + policy flags panel |
| I24 | Shipping & delivery settings (rates, zones, templates) | Both | Logistics / Shipping | exists | Shipping tab |
| I25 | B2B / wholesale centre (quotes, bulk buyers) | AliExpress/Alibaba | B2B2C Center | exists | B2B tab + RFQ inbox |
| I26 | DS Center — dropshipping product research (Winning Products, Fast Delivery, Recommend for You) | AliExpress | ds.aliexpress.com | exists | DS Centre built 2026-11-27 in rebuilt Seller Center (perfection pass) |
| I27 | Product Analysis tool (paste link → trend/price/logistics) | AliExpress | DS Center | missing | Add analysis view (demo data from catalogue) |
| I28 | RFQ for product sourcing (request-for-quote form) | AliExpress | DS Center | exists | RFQ page exists (quote/sample requests) |
| I29 | Seller apps / app store | Amazon | Seller Center → Apps | partial | Apps tab exists; content is demo — verify/fill |
| I30 | Point of Sale (POS) | Amazon/Shopify | Sales channels | exists | POS tab |

## J. Nook extras (not on Amazon/AliExpress — keep, do not remove)

| Feature | Notes |
|---|---|
| Wholesale / bulk pricing tiers + minimum order | `wholesale` view, bulk mode on PDP |
| Suppliers directory + supplier search | `suppliers` view |
| Samples & inspection / trade services pages | `samples`, `trade` views |
| Product comparison page | `compare` view |
| Bilingual EN/BN toggle across the site | `store-language.js` |
| Demo localStorage state (cart, orders, wishlist, reviews) | Keep — the whole site is frontend-only |

## Build order recommendation (for the coordinator)

1. **Homepage & discovery (A, B):** hero + countdown, SuperDeals + Bundle Deals carousels, More-to-love infinite scroll, Choice badge/strip/filter, search suggestions + image search, header account dropdown + city picker, back-to-top + floating rail.
2. **Product page (C):** photo reviews + helpful votes, real Q&A list, Follow store + store coupons, Frequently Bought Together + related rail.
3. **Cart/checkout/orders (D, E):** save-for-later, free-shipping bar, cart by store, address book + saved payments, gift option, cancel order, invoice, dispute form, CSV export.
4. **Savings & account (F, G):** coupons centre + hero codes, coins + check-in, welcome deal, notifications centre, followed stores.
5. **Footer/trust (H):** full multi-column footer, policy pages, trending searches, affiliate page.
6. **Seller (I):** registration flow, add-product form, diagnosis, bulk ops, disputes, ads builder, health check, DS Center + product analysis, affiliate panel, reports export.
