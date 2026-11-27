# Nook Market — Feature Gap Research (DRAFT)

- **Date:** 2026-11-27
- **Status:** DRAFT — not final. AliExpress section updated with live homepage inspection (27 Nov 2026, EN/BDT render). Amazon section is still draft / unverified from public sources only; Amazon live findings have not arrived yet. The final gap list will be set after those arrive.
- **Scope:** FEATURES ONLY. No code, assets, branding, logos, or copied text from Amazon or AliExpress are reproduced here; all features are described in own words.
- **Sources:** Public web search results and secondary guides (Amazon/AliExpress feature round-ups, help pages, app-store listings) plus, for AliExpress, a live homepage inspection supplied by the parent agent on 27 Nov 2026. Direct fetch of the Amazon homepage returned almost no usable text (crawled copy, 45 days old); direct fetch of the AliExpress homepage timed out, so live detail below comes from the supplied inspection, not from my own fetch.
- **Nook baseline used for comparison** (from the brief only — the Nook repo was not read): static frontend marketplace, 42 products, 46 departments, 256 subcategories, homepage with deals hero, department tiles, Discover products grid with search / filters / sort / pagination, product detail modal, cart/bag + saved items in localStorage, mock checkout / orders / account / returns, commerce pages (help, buyer protection, seller center), AliExpress-style "All Categories" mega-menu, AliExpress palette (white, near-black, sale red).
- **Status key:** `Yes` = Nook already has it per the brief · `Partial` = present in a simpler/mock form · `No` = not in the brief · `Uncertain` = the brief is unclear on this point.

---

## 1. Amazon — draft (UNVERIFIED, public sources only)

### 1.1 Homepage sections

| # | Feature | What it is | Nook has it? | How it could map to Nook (frontend-only) |
|---|---|---|---|---|
| A-H1 | Top header bar | Persistent header: logo, delivery-location picker, central search, language selector, account menu, returns/orders link, cart count | Partial | Nook has header/search/cart; add a delivery-location picker as a static selector that filters/shades delivery estimates |
| A-H2 | Secondary nav strip | Slim strip under the header with quick links to sale events, same-day delivery, buy-again, lists, membership | No | Static link strip under Nook header pointing to existing deals / orders / saved pages |
| A-H3 | "All" departments sidebar | Hamburger that opens a full department tree / sidebar menu | Yes | Nook mega-menu already covers this; a slide-in sidebar variant is a cheap alternative layout |
| A-H4 | Rotating hero / promo banners | Large rotating promotional banners for sales and featured categories | Yes | Nook deals hero already covers this; add rotation + per-banner coupon code |
| A-H5 | Category / department cards | Tiled cards linking into departments | Yes | Nook department tiles already cover this |
| A-H6 | Deals rail / featured deals | Curated deal tiles on the homepage, refreshed daily | Partial | Nook deals hero exists; add a dedicated deals rail fed by discounted products in the 42-item data set |
| A-H7 | Personalised recommendation rows | Rows such as "based on your browsing / purchase history" and "customers also viewed" | No | Derive from localStorage browsing/cart history; purely client-side ranking over the 42 products |
| A-H8 | "Buy Again" row | One-tap reorder of previously bought items | Partial | Mock orders exist; add a Buy Again row sourced from mock order history |
| A-H9 | Recently viewed strip | Horizontal strip of products the visitor has opened | No | Track viewed product IDs in localStorage; render as a strip on home + product modal |
| A-H10 | Best-sellers / top-rated rows | Ranked rows by sales or rating within a category | Partial | Nook has sort; add ranked rows using existing sold-count / rating fields |
| A-H11 | Seasonal sale landing pages | Dedicated pages for big sale events (e.g. Prime Day, Black Friday) | No | Static sale landing page reusing the deals hero + filtered grid |
| A-H12 | Footer with rich link columns | Multi-column footer: account, help, policies, about, international sites | Partial | Nook has commerce pages; expand footer link columns to point at them |

### 1.2 Search & discovery

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-S1 | Keyword search with autocomplete | Search box suggesting queries/products as you type | Partial | Nook has search; add suggestion dropdown from product titles + department names |
| A-S2 | Search scoped by department | Dropdown beside search to limit the query to one department | No | Add department selector to the search bar, filtering the Discover grid |
| A-S3 | Faceted filters | Left-hand filters: category, brand, price range, rating, availability, shipping speed, seller | Partial | Nook has filters; extend with brand, rating threshold, in-stock, and shipping-speed facets from product fields |
| A-S4 | Sort options | Sort by relevance, price, rating, newest, best sellers | Yes | Nook sort already covers this |
| A-S5 | AI shopping assistant (chat) | Conversational assistant answering product questions, comparing items, suggesting picks (formerly Rufus, now Alexa for Shopping in the US) | No | Frontend-only mock: rule-based Q&A over product data (no real AI backend); or a static "ask" panel with canned answers |
| A-S6 | Visual / image search | Search by uploading a photo or scanning a barcode | No | Hard frontend-only; closest mock is a "search by image" button that maps to a category browse — low priority, mark as stretch |
| A-S7 | Price-history chart + price alerts | Chart of a product's price over up to a year; alert when it drops to a target | No | Fake history can be generated per product; alert = localStorage watchlist with a badge when the mock price changes |
| A-S8 | Compare with similar items | Side-by-side comparison table of similar products | No | Add a compare tray (pick 2–3 products, table of price/rating/specs) — all client-side |
| A-S9 | "Customers also bought / viewed" | Related-product recommendations on search and product pages | No | Same data trick as A-H7: co-occurrence is faked by same-department + rating ranking |
| A-S10 | Search operators (exact phrase, exclude term) | Quoted phrases and minus-sign exclusion in queries | No | Small parser addition to Nook's client-side search |

### 1.3 Product pages

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-P1 | Image gallery with zoom / 360° view | Multiple images, hover zoom, sometimes a rotatable view | Partial | Nook modal has images (uncertain if zoom exists); add zoom-on-hover + thumbnail strip |
| A-P2 | Variant picker (size / colour / style) | Options that change price, image and stock | Uncertain | If products lack variants, add a variant field to product data and a picker in the modal |
| A-P3 | Star rating summary + rating histogram | Average stars plus a breakdown of how many 5/4/3/2/1-star reviews | Uncertain | Needs review data; add a small static review set per product or a generated distribution |
| A-P4 | Written reviews with photos, helpful votes, verified-purchase badge | Customer reviews, sortable/filterable, with images and "helpful" voting | No | Add a reviews block in the modal from a local reviews data file; helpful votes stored in localStorage |
| A-P5 | Customer Q&A section | Questions from shoppers answered by sellers/other buyers | No | Static Q&A list per product (or per department) in the modal; "ask a question" writes to localStorage only |
| A-P6 | Seller info + other sellers / offers list | Who sells it, their rating, and alternate offers with prices | Partial | Nook has storefronts/seller center page (uncertain if per-product seller shown); add seller name + rating on the card/modal |
| A-P7 | Delivery estimate + stock status | "Get it by [date]", in-stock / only-X-left messaging | No | Compute a mock delivery date from a per-product shipping-days field; low-stock badge from a stock field |
| A-P8 | Quantity discounts / bulk pricing | Cheaper per-unit price when buying several | No | Add a quantity-tier field; show "buy 3, save X%" in the modal |
| A-P9 | "Frequently bought together" bundle | A bundle of complementary items with one combined add-to-cart | No | Curate bundles in data (same-department companions); one-click add-all |
| A-P10 | Product details / spec table + size charts | Structured specifications, dimensions, materials, size guide | Uncertain | Add a spec table to the modal from product fields |
| A-P11 | Share product | Share link / copy link / share to social apps | No | Copy-link button + share links; trivial frontend addition |
| A-P12 | Report / safety info | Links to report a listing, safety warnings, recall info | No | Small "report this listing" link opening the help page — low priority |

### 1.4 Cart & checkout

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-C1 | Cart with quantity edit, save-for-later, gift option | Editable line items, move to saved-for-later, mark as gift | Partial | Nook cart exists; add save-for-later (move to saved list) and gift checkbox |
| A-C2 | Subtotal, savings summary, free-shipping progress bar | Running totals plus a bar showing how far from free shipping | No | Progress bar toward a mock free-shipping threshold using cart total |
| A-C3 | One-click / express checkout | Single-action purchase using stored address + payment | Partial | Mock checkout exists; add an express button that skips straight to mock confirmation |
| A-C4 | Multiple delivery addresses / address book | Saved addresses selectable at checkout | Uncertain | Mock checkout may include address; add an address-book section in account |
| A-C5 | Payment methods manager | Saved cards, gift-card balance, instalment options | Uncertain | Mock only: saved payment methods list in account, no real processing |
| A-C6 | Order review + confirmation page | Review step, then confirmation with order number and ETA | Partial | Mock checkout/orders exist; verify confirmation shows order number + ETA |
| A-C7 | Buy Now button | Skip the cart and go straight to checkout for one item | No | Add Buy Now in the modal that opens mock checkout with that item |
| A-C8 | Subscribe & Save | Recurring scheduled deliveries of essentials at a discount (up to ~15%) | No | Mock subscription toggle on eligible products; shows in account as a schedule list |
| A-C9 | Digital coupons clipped at checkout | Per-product coupons you "clip" before buying; discount applies at checkout | No | Add a coupon field per product + a coupons wallet in account; clip = localStorage flag |
| A-C10 | Gift cards / promo-code entry | Redeem gift cards or enter promo codes at checkout | No | Promo-code input in mock checkout accepting a few hard-coded codes |

### 1.5 Accounts, orders, delivery & tracking

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-O1 | Orders list with status timeline | Past orders with placed → shipped → delivered tracking steps | Partial | Mock orders exist; add a visual status timeline per order |
| A-O2 | Track package (live map / milestones) | Shipment milestones and estimated delivery window | No | Mock tracking page per order with staged milestones |
| A-O3 | Returns & refunds flow | Start a return, pick a reason, print a label, track refund | Partial | Mock returns exist; add reason picker + refund-status steps |
| A-O4 | Buy Again / reorder | Reorder any past order in one tap | No | See A-H8; button on each mock order |
| A-O5 | Account hub (payments, addresses, login/security, notifications) | Central settings hub with tiles for each area | Partial | Mock account exists; expand into hub tiles |
| A-O6 | Order notifications / shipment alerts | Email/push alerts when an order ships or is delivered | No | In-app mock notification centre (localStorage) — no real push |
| A-O7 | Delivery instructions / day selection | Choose delivery day, leave-at-door instructions | No | Fields in mock checkout stored per order |
| A-O8 | Same-day / fast delivery badge | Badge and filter for items eligible for same-day delivery | No | Add a fast-delivery flag per product + filter |

### 1.6 Deals, coupons & savings

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-D1 | Today's Deals hub | Central page for all current discounts | Partial | Nook deals hero exists; add a dedicated deals page |
| A-D2 | Lightning Deals (time/quantity-limited) | Short-window deals with a countdown and "% claimed" bar | No | Countdown timer + claimed-% bar on deal cards, driven by mock end-times |
| A-D3 | Deal of the Day | One deep discount per day | No | Pick one discounted product daily (date-seeded) for the hero |
| A-D4 | Coupons page (browse all coupons) | A page listing every clippable coupon by category | No | Coupons page from product coupon fields |
| A-D5 | Outlet / clearance section | Overstock and discontinued items at markdown | No | Filter view: products flagged clearance |
| A-D6 | Warehouse / renewed (open-box, used) | Used, open-box and refurbished items at lower prices | No | Add a condition field (new / open-box / refurbished) + filter |
| A-D7 | Low-price / budget storefront (Haul-style) | Separate section for items under a low price cap with its own shipping rule | No | "Under ৳X" browse view; easy filter view over existing data |
| A-D8 | Price-drop alerts on saved items | Notification when a wish-listed item's price falls | No | Compare saved-item prices against a stored snapshot; badge in saved list |

### 1.7 Seller / storefronts

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-SF1 | Seller storefront pages | A branded page per seller with their full catalogue | Partial | Nook has a seller-center page (uncertain if per-seller storefronts exist); add store pages from the 5-store data pattern used in the sister BD Marketplace build — here, derive stores from product data |
| A-SF2 | Follow a store / seller | Follow a seller to get their new arrivals and deals | No | Follow button storing store IDs in localStorage; followed-store row on home |
| A-SF3 | Seller ratings & feedback profile | Public seller rating, review count, response history | No | Seller rating block on store pages from static data |
| A-SF4 | Brand stores | Brand-owned pages with curated collections | No | Same mechanism as A-SF1, grouped by brand field |

### 1.8 Reviews, lists & membership

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-R1 | Wish lists (multiple, shareable) | Named lists you can share; price-drop alerts on listed items | Partial | Nook saved items exist (single list); upgrade to named/multiple lists + share link |
| A-R2 | Gift registries (baby / wedding) | Registries others can buy from | No | Mock registry page: a shareable saved-list variant — low priority |
| A-R3 | Membership perks (Prime-style) | Paid tier: fast/free shipping, exclusive deals, streaming, early deal access | No | Mock "Nook Plus" tier: badge, free-shipping threshold waived, member-only deals flag |
| A-R4 | Early access to deals for members | Members get timed deals before everyone else | No | Gate Lightning Deals by a mock membership flag in localStorage |
| A-R5 | Reviewer rewards / Vine-style programme | Trusted reviewers receive products to review | No | Not applicable frontend-only; skip |
| A-R6 | Helpful-vote / review sorting | Sort reviews by most helpful / most recent; vote helpful | No | See A-P4 |
| A-R7 | "Inspired by your browsing" / personal feed | Algorithmic home feed based on activity | No | See A-H7 |

### 1.9 Other notable Amazon features

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| A-X1 | Voice shopping via assistant | Order/manage lists by voice | No | Out of scope for a static frontend; skip |
| A-X2 | Grocery / fresh delivery | Separate grocery flow with delivery slots | No | Out of scope unless a grocery department is added |
| A-X3 | Try-before-you-buy (fashion) | Order clothes, try at home, pay only for what you keep | No | Mock-only badge; not meaningful without real fulfilment — skip |
| A-X4 | Help / customer-service hub | Searchable help, contact options, order-issue self-service | Partial | Nook help page exists; add order-issue self-service links into mock orders |

---

## 2. AliExpress — updated with live inspection (27 Nov 2026, EN/BDT)

Live render notes folded in below. Each item is tagged `[LIVE]` where the supplied inspection confirms it, `[SEARCH]` where it comes only from public sources, and `[NOT SEEN]` where the live render did not show it (absence is for this render only — the hero rotates and the feed is infinite-scroll).

### 2.1 Header & navigation — live

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-H1 | Big central search with image-search button `[LIVE]` | Large search box (placeholder "I'm shopping for…"), a search-by-image button and a search button | Partial | Nook has search; add the image-search button as a visual affordance (mock/stretch — see A-S6) and a friendlier placeholder |
| X-H2 | Language / currency / country selector with flag `[LIVE]` | EN/BDT selector with Bangladesh flag in the header | No | Add a static EN/BDT + currency selector in Nook's header; prices already in BDT per the brief's context |
| X-H3 | App-download prompt with QR code `[LIVE]` | Header link "Download the app" showing a QR code and app-store links on hover | No | Add a small app-promo element in the header/footer (static QR-style placeholder linking nowhere real, or to Nook's own page) |
| X-H4 | Account hover menu (signed out) `[LIVE]` | Menu listing: Sign in, Register, My Orders, My Coins, Message Center, Payment, Wish List, My Coupons, Settings, Business, DS Center, Seller Log In, Return & refund policy, Help Center, Disputes & Reports, Report IPR infringement, Penalties information | Partial | Nook has mock account/orders/returns/help; expand its account menu to mirror this list (all pointing at existing mock pages) |
| X-H5 | Cart indicator "Cart — 0 items" `[LIVE]` | Header cart link showing item count | Yes | Nook cart already shows this |
| X-H6 | Top nav quick categories `[LIVE]` | Strip with SuperDeals, Business, Automotive, Appliances, Women's/Men's Clothing, Toys & Games, Beauty & Health, Home & Living, "More" | Partial | Nook has department tiles + mega-menu; add a slim quick-category strip under the header |
| X-H7 | "More" overflow dropdown `[LIVE]` | Overflow menu holding extra categories (in this render, only Jewelry & Accessories) | No | Add overflow handling to Nook's top strip so long category lists collapse into "More" |
| X-H8 | All Categories mega-menu, 25 top categories `[LIVE]` | Button opening a wide menu of top categories | Yes | Nook mega-menu already covers this (Nook has 46 departments vs 25 top categories seen live) |
| X-H9 | Mega-menu hover panels: Recommended / Shop By Brand / grouped subcategories `[LIVE]` | Hovering a category shows sub-groups: Recommended (New Arrivals, Best Sellers, Special Offers, Top Deals, Black Friday Sale), a brand list, plus grouped subcategories | Partial | Nook mega-menu exists; add the Recommended + Shop By Brand groupings inside each panel (data already exists: departments, subcategories, products) |
| X-H10 | Right-side floating rail: Cart, Messages, Coupons, Feedback `[LIVE]` | Fixed side rail with quick links to cart, messages, coupons and feedback | No | Add a fixed right rail with Cart / Coupons / Help / Feedback shortcuts — cheap, high-visibility |
| X-H11 | "Back to top" button while scrolling `[LIVE]` | Button appearing after scrolling down | No | Trivial frontend addition |

### 2.2 Homepage sections — live

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-P1 | Rotating sale hero with coupon tiles `[LIVE]` | Hero banner (Black Friday variant seen; rotates to an "UP TO 80% OFF" variant) with coupon tiles, e.g. 1,100৳ off orders of 7,400৳+ with a code | Partial | Nook deals hero exists; add rotation between 2+ hero variants + coupon-code tiles with copy-to-clipboard |
| X-P2 | "Free shipping — On all Choice items" strip + commitment dialog `[LIVE]` | Banner strip opening an "AliExpress Commitment" dialog explaining the shipping/service promise | No | Add a commitment strip above the grid opening a dialog with Nook's shipping/returns promise (ties into existing buyer-protection page) |
| X-P3 | "Today's deals": Bundle deals + SuperDeals carousels `[LIVE]` | Two side-by-side carousels, 6 products each — Bundle deals ("3 from US $2.99") and SuperDeals ("Up to 80% off") | Partial | Nook deals hero exists; split deals into two labelled carousels (bundle vs super-deal) using discount/price data |
| X-P4 | Sale end date / countdown context `[LIVE]` | Sale end shown (Dec 4 in this render); no standalone flash-sale label and no countdown except the sale end | Partial | Nook: add a sale-end date + countdown timer to the deals hero |
| X-P5 | "More to love" infinite-scroll grid `[LIVE]` | Large product grid that loads more on scroll (loading spinner, no Load-more button) | Partial | Nook Discover grid has pagination; add infinite-scroll as an alternative/option, or keep pagination and note the difference |
| X-P6 | Bulk Saver Hub / "Buy again" B2B section `[LIVE]` | Section aimed at bulk/business buyers (tax exemptions, express payment, financial support, factory-direct supply, dropshipping items, local warehouses, personalised sourcing) with Popular picks | No | Frontend-only: a "Bulk / Business" landing strip reusing the seller-center page; "Buy again" ties to mock orders |
| X-P7 | No standalone category-tile grid on homepage `[LIVE]` | Categories reached only via mega-menu, top nav, More dropdown and footer links — no department-tile grid | Yes (Nook differs) | Nook HAS department tiles; this is a deliberate divergence, not a gap — keep tiles, they aid discovery with only 42 products |
| X-P8 | No standalone Choice hub on homepage `[LIVE]` | No separate Choice section seen in this render (Choice appears only as a badge on cards) | Uncertain | Nook has no Choice equivalent; a curated "Nook Choice" badge/filter is a possible mapping — see X-D1 |
| X-P9 | Footer: SEO text blocks, trending searches, link columns, social links, multi-language list, group links `[LIVE]` | Long footer with expandable SEO text, trending-search list, Customer service / Shopping with us / Collaborate with us / Help columns, "Pay with" heading, "Stay connected" social icons, multi-language sites, Alibaba Group links, legal bar | Partial | Nook has commerce pages; expand the footer with trending searches, SEO text block, social links and the same column structure |

### 2.3 Product cards — live

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-C1 | Price + old strikethrough price on every card `[LIVE]` | Current price shown with the old price struck through | Uncertain | If Nook cards lack old prices, add an old-price field to product data |
| X-C2 | Explicit discount % on deal cards `[LIVE]` | SuperDeals cards show the discount as a % (-48%, -43%, -81%) | No | Compute % from old vs current price and show it as a badge |
| X-C3 | Star rating + sold count on cards `[LIVE]` | Cards show stars, review count in brackets (e.g. 4.8 (14)) and units sold | Partial | Nook products likely carry rating/sold fields (used by sort); surface both on the card |
| X-C4 | "Saved" / amount-saved label `[LIVE]` | Cards show how much the buyer saves | No | Compute from old − current price; show as a "save ৳X" label |
| X-C5 | "Free shipping" label on cards `[LIVE]` | Shipping promise shown per card | No | Add a free-shipping flag per product + label |
| X-C6 | Per-unit price for bundles ("৳/pc") + "Bundle deals" tag `[LIVE]` | Bundle cards show a per-piece price and a bundle tag | No | Add bundle flag + per-unit price to product data for multi-packs |
| X-C7 | "WELCOME DEAL · Free shipping" tag `[LIVE]` | First-order deal tag on some cards | No | Add a welcome-deal flag for a subset of products, shown to signed-out/mock-new visitors |
| X-C8 | "Choice" badge (yellow) and sale badges (pink Black Friday) `[LIVE]` | Badges marking curated/fast-shipping items and sale items | No | Add badge fields (Choice-style curated badge, sale badge) to product data |
| X-C9 | Heart (wishlist) icon top-right of image `[LIVE]` | One-tap save to wishlist from the card | Yes | Nook saved items exist; check the heart is on the card image (not only in the modal) |
| X-C10 | Quick add-to-cart icon bottom-right of image `[LIVE]` | Add to cart without opening the product page | No | Add a quick-add button on card hover — high-value, easy |
| X-C11 | No store name on homepage cards `[LIVE]` | Cards do not show the seller/store name | Uncertain | If Nook cards show store names, this is a divergence to keep or drop; if not, no action |
| X-C12 | "More to love" card layout: image, title, sold count, stars, price, old price `[LIVE]` | Standard card anatomy for the main feed | Partial | Nook Discover cards likely match this; verify title/sold/stars/price are all present |

### 2.4 Choice / SuperDeals / coins / coupons

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-D1 | Choice — curated fast-shipping tier `[SEARCH]` | Vetted items with faster (5–10 day) shipping, consolidated parcels, easier returns, exclusive discounts | No | "Nook Choice" badge + filter: flag a subset of products as curated/fast-shipping with a free-shipping promise |
| X-D2 | SuperDeals — daily deep-discount hub `[LIVE]` | Daily deals section with steep markdowns (up to 80% off in this render), discount applied automatically, no code needed | Partial | Nook deals hero exists; add a dedicated SuperDeals-style page/rail with auto-applied discounts |
| X-D3 | Bundle deals — buy 3+ together cheaper `[LIVE]` | Buy 3–10 items together at a lower price, shipped as one parcel (app-only in some reports) | No | Bundle pricing in data + "add bundle" action; see X-C6 |
| X-D4 | Coins reward currency `[SEARCH]` + `[NOT SEEN on homepage]` | Earn coins (daily check-in, reviews) and spend them on discounts/coupons; app-only in reports; My Coins appears only in the account menu live | No | Mock coins wallet in account: earn on mock actions (daily visit, saving items), spend as a discount at mock checkout — all localStorage |
| X-D5 | Coupons: global / store / Choice, stackable `[SEARCH]` + `[LIVE: hero codes, rail, My Coupons]` | Coupons from the platform and from sellers, often combinable; hero coupon codes (e.g. 1,100৳ off 7,400৳+) and a Coupons entry in the side rail and account menu; no separate Coupons Center seen live | No | Coupon wallet + per-product and per-store coupons, stackable in mock checkout; hero code tiles with copy button |
| X-D6 | Welcome Deal for new users `[SEARCH]` + `[LIVE: tag seen]` | Steep first-order deals for new accounts | No | See X-C7 |
| X-D7 | Sale-event promo codes (e.g. 11.11 codes) `[SEARCH]` | Threshold codes ($ off orders over $X) during sale events | No | Hard-coded threshold promo codes in mock checkout (see A-C10) |
| X-D8 | Daily check-in / gamified rewards `[SEARCH]` | Daily login rewards, spinning coupon wheels, coin-collection mini-games | No | Mock daily check-in button in account awarding coins (see X-D4) — cheap engagement feature |
| X-D9 | Flash-sale countdown timers `[SEARCH]` | Countdown timers on time-limited deals | No | See A-D2; live render showed no countdown except the sale end date |

### 2.5 Search & discovery (AliExpress)

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-S1 | Search with filters (price, shipping, ratings, colour/material) `[SEARCH]` | Faceted filtering of results | Partial | Same as A-S3 — extend Nook filters |
| X-S2 | Filter by shipping origin / local warehouse / delivery speed `[SEARCH]` | Narrow to local-warehouse or fast-delivery items | No | Add a shipping-speed/local-stock facet from product fields |
| X-S3 | Personalised home feed (algorithmic recommendations) `[SEARCH]` | Home tab as a recommendation feed based on interests/browsing | No | See A-H7 |
| X-S4 | Search by image `[LIVE]` | Camera/upload image search from the header | No | See A-S6 |
| X-S5 | Trending searches list (footer) `[LIVE]` | Long list of popular search terms in the footer | No | Add a trending-searches row/footer list from product/department keywords |
| X-S6 | Dropshipping Center (DS Center) `[SEARCH]` + `[LIVE: menu link]` | Research portal for resellers: bestsellers, fast-delivery feed, product analysis, sourcing requests, API | No | Link from seller center to a mock "DS Center" page listing bestsellers by sold count — frontend-only |

### 2.6 Product pages (AliExpress)

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-PP1 | Multiple images with zoom `[SEARCH]` | Gallery with enlarge/zoom | Partial | See A-P1 |
| X-PP2 | Variant picker (colour/size/bundle) `[SEARCH]` | Options changing price/image | Uncertain | See A-P2 |
| X-PP3 | Photo & video customer reviews `[SEARCH]` | Reviews with buyer photos/videos, order counts, seller responses | No | See A-P4; add photo-capable review display (use existing product images as placeholders — no new assets) |
| X-PP4 | Sold count + store rating on the page `[SEARCH]` | "X sold" and seller feedback score near the title | Partial | Surface sold count + seller rating in the modal |
| X-PP5 | Shipping options with prices & delivery windows `[SEARCH]` | Standard / Choice / express options with fees and ETAs by address | No | Show 2–3 mock shipping options with fees/ETAs in the modal/checkout |
| X-PP6 | Store coupons on the product page `[SEARCH]` | Coupons listed under the price, collectible on the page | No | Show collectible store coupon under the price in the modal |
| X-PP7 | "Sold By" block with Message + Follow `[SEARCH]` | Seller identity, message button, follow button | No | Add a Sold-By block in the modal; Message = mock (localStorage note), Follow = localStorage |
| X-PP8 | Item remarks at checkout (note to seller) `[SEARCH]` | Short note to the seller attached to an item at checkout | No | Add a per-item note field in mock checkout |
| X-PP9 | FAQ section on the product page `[SEARCH]` | Answers to common questions about the product | No | Static FAQ per department in the modal |
| X-PP10 | Live / recorded livestream link on the product `[SEARCH]` | Products being livestreamed (or with a recording) link to the stream | No | Mock "video" tab in the modal linking to a short clip — needs video assets; low priority / skip unless assets exist |

### 2.7 Cart, checkout, orders & tracking (AliExpress)

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-O1 | Cart grouped by store `[SEARCH]` | Cart items grouped under each store with per-store coupons | No | Group Nook cart by store/seller; per-store subtotal + coupon |
| X-O2 | Checkout with multiple payment methods `[SEARCH]` | Cards, PayPal, local wallets, buy-now-pay-later in some markets | Uncertain | Mock checkout: payment-method selector (mock only) |
| X-O3 | Real-time order tracking with milestones `[SEARCH]` | Live tracking from dispatch to delivery | No | See A-O2 — mock tracking timeline |
| X-O4 | Buyer Protection: escrow + 3 pillars `[SEARCH]` + `[NOT SEEN on homepage]` | Payment held until delivery confirmed; refunds for missing/late/wrong items; free returns within 15 days (90 days in some reports) | Partial | Nook has a buyer-protection page; surface the promise on product cards/checkout and add a protection-period note per order — no homepage label was seen live, so Nook should not assume a homepage badge is standard |
| X-O5 | Dispute flow (Open Dispute from order) `[SEARCH]` + `[LIVE: menu link]` | Raise a dispute from an order; platform-mediated resolution | Partial | Mock returns exist; add "Open dispute" action on mock orders linking to the returns/dispute flow |
| X-O6 | Confirm-delivery step releasing payment `[SEARCH]` | Buyer confirms receipt, which releases escrow to the seller | No | Add a "Confirm delivery" button on delivered mock orders |
| X-O7 | Message Center (buyer↔seller chat history) `[SEARCH]` + `[LIVE: menu + rail]` | Archived chat with sellers, accessible from account and side rail | No | Mock message centre page with canned seller replies stored in localStorage |
| X-O8 | Order remarks / delivery notes `[SEARCH]` | Note attached to the order at checkout | No | See X-PP8 |

### 2.8 Seller / storefronts, live & social (AliExpress)

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-SF1 | Seller storefront pages with Follow + Contact `[SEARCH]` + `[LIVE: Shop By Brand, Seller Log In]` | Store pages with their catalogue, follow and contact buttons | Partial | See A-SF1/A-SF2 |
| X-SF2 | Shop By Brand lists `[LIVE]` | Brand browsing inside the mega-menu | No | Add a brand index (from a brand field) in the mega-menu and/or a brands row |
| X-SF3 | Seller Log In / seller registration entry points `[LIVE]` | Header menu and footer links for sellers to log in or register | Partial | Nook seller-center page exists; add prominent Seller Log In / Register links in header menu + footer |
| X-SF4 | Live shopping (livestreams with buyable products) `[SEARCH]` | Sellers stream live, demonstrate products, answer questions, viewers buy in-stream | No | Frontend-only mock: a "Live" strip with scheduled mock streams — needs video; low priority |
| X-SF5 | Affiliate programme `[SEARCH]` | Earn commission sharing product links | No | Out of scope for a static demo; skip |
| X-SF6 | "Stay connected" social links `[LIVE]` | Footer links to social platforms/messaging apps | No | Add social icon links in the footer (placeholder links to Nook's own pages if no real profiles) |
| X-SF7 | Multi-language site list `[LIVE]` | Footer list of language/region sites | No | Language selector (see X-H2) covers the functional part; a footer list is cosmetic |

### 2.9 Account extras (AliExpress)

| # | Feature | What it is | Nook has it? | How it could map to Nook |
|---|---|---|---|---|
| X-A1 | Wish List (separate from cart) `[LIVE: menu]` | Saved items list in the account menu | Yes | Nook saved items cover this; ensure it is reachable from the account menu too |
| X-A2 | My Coupons wallet `[LIVE: menu + rail]` | Collected coupons in one place | No | See X-D5 |
| X-A3 | My Coins balance `[LIVE: menu only]` | Coin balance in the account menu (no homepage balance seen) | No | See X-D4 |
| X-A4 | Payment settings page `[LIVE: menu]` | Manage payment methods | Uncertain | See A-C5 |
| X-A5 | Settings page `[LIVE: menu]` | Account settings | Uncertain | Mock account settings section |
| X-A6 | Business / wholesale entry (AliExpress Business) `[LIVE]` | B2B buying: tax exemptions, bulk pricing, financial support | No | See X-P6 |
| X-A7 | Help Center, Disputes & Reports, Return & refund policy, Report IPR, Penalties info `[LIVE: menu + footer]` | Policy/help links in account menu and footer | Partial | Nook has help/buyer-protection/returns pages; add disputes + IPR-report links pointing at help |

---

## 3. Cross-cutting observations

- **Nook's department tiles are a divergence, not a gap.** Live AliExpress has no homepage category-tile grid; Nook's tiles aid discovery across only 42 products and should be kept.
- **Buyer Protection is not a homepage badge on AliExpress (this render).** It lives in the commitment dialog, policy pages and order flows. Nook should surface it at checkout/order level rather than copying a homepage badge that was not seen.
- **Choice is a badge, not a hub (this render).** No standalone Choice hub was seen; Choice appears as a yellow badge and a free-shipping strip. A "Nook Choice" badge + filter is the faithful mapping, not a whole hub page.
- **Cards carry the selling job.** AliExpress cards show price, old price, discount %, stars, sold count, saved amount, free-shipping label, badges, wishlist heart and quick-add — most of which Nook can add from existing or trivially-added product fields.
- **Amazon's edge is account depth (lists, Subscribe & Save, Buy Again, price history); AliExpress's edge is deal mechanics (coins, stackable coupons, bundles, Choice).** Nook can borrow both cheaply because both are mostly localStorage + product-field work.
- **Unverified / still to check:** everything in Section 1 (Amazon) until live Amazon findings arrive; AliExpress product-page, cart, checkout, order-tracking and live-stream details beyond the homepage render (marked `[SEARCH]`); exact countdown/flash-sale behaviour (hero rotates); whether Nook cards already show old price / sold count / store name (marked `Uncertain` above).

---

## 4. Ranked top 15 gaps most worth adding to Nook

Ranked by (value to a shopper browsing a 42-product demo) ÷ (frontend-only effort). All are implementable with product-field additions + localStorage; none needs a backend.

1. **Quick add-to-cart + wishlist heart on product cards** (X-C9/X-C10) — the single biggest shopping-flow win; one tap without opening the modal.
2. **Discount % badge + old price + "save ৳X" on cards** (X-C2/X-C1/X-C4) — makes deals legible at a glance; computed from two price fields.
3. **Reviews block in the product modal (stars, histogram, written reviews, helpful votes)** (A-P3/A-P4, X-PP3) — the largest trust gap on both reference sites; needs a small local reviews data file.
4. **Lightning Deals / Today's Deals with countdown + "% claimed"** (A-D1/A-D2, X-D2) — gives the deals hero urgency and a reason to return; mock end-times + date-seeded Deal of the Day.
5. **"Nook Choice" curated badge + filter + free-shipping strip** (X-D1/X-P2/X-C8) — mirrors the live AliExpress trust tier as a badge/filter, not a hub; flags a subset of products.
6. **Coupons: clippable per-product + per-store coupons, a coupons wallet, hero code tiles** (A-C9, X-D5) — the core AliExpress saving mechanic; clip = localStorage flag applied in mock checkout.
7. **Recently viewed strip + "customers also viewed" recommendations** (A-H9/A-S9, X-S3) — purely client-side from localStorage history + same-department ranking.
8. **Compare products side-by-side** (A-S8) — compare tray for 2–3 products; all client-side table.
9. **Buy Again row + one-tap reorder from mock orders** (A-H8/A-O4, X-P6) — reuses existing mock orders; high retention value.
10. **Seller storefront pages with Follow + Sold-By block in the modal** (A-SF1/A-SF2, X-SF1/X-PP7) — gives the 42 products a store structure; follow = localStorage.
11. **Mock coins wallet + daily check-in** (X-D4/X-D8) — cheap engagement loop; coins earned on mock actions, spent at mock checkout.
12. **Delivery estimate + stock status + shipping options in the modal** (A-P7, X-PP5) — "get it by [date]", low-stock badge, 2–3 mock shipping options; needs shipping-days + stock fields.
13. **Floating right rail (Cart / Coupons / Help / Feedback) + Back-to-top button** (X-H10/X-H11) — high-visibility navigation seen live; trivial to add.
14. **Customer Q&A section in the product modal** (A-P5, X-PP9) — static Q&A per product/department; "ask" writes to localStorage only.
15. **Cart grouped by store + free-shipping progress bar + save-for-later** (X-O1, A-C2/A-C1) — makes the cart feel like a marketplace; per-store subtotals and a threshold bar from the cart total.

### Deliberately NOT in the top 15
- Image/barcode search, live shopping/video, voice shopping, affiliate programme, real payments/tracking — need a backend, real assets, or real fulfilment; mock versions would be misleading or low-value in a static demo.
- Standalone Choice hub, standalone category-tile removal — contradicted by the live render (Choice is a badge; Nook's tiles are a useful divergence).
- Gift registries, Vine-style reviewer programme — low relevance for a 42-product demo.
