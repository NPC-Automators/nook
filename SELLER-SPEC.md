# Nook Seller Center — Full Build Spec (AliExpress-style)

**Purpose:** Specify the complete Nook Seller Center so the build coordinator can
implement it from this document alone. AliExpress-style in *structure and
capability only* — all wording, branding, and data are Nook's own. Nothing is
copied from AliExpress (no AliExpress text, logos, or assets).

**Constraints (non-negotiable):**
- Frontend only. Static site, `node server.mjs`, port 3000. No backend, no new
  dependencies, no real payments, no real email/SMS. All state in
  `localStorage` under the existing `nook-market-` prefix.
- Theme = measured AliExpress palette already used on Nook: page/card white
  `#FFFFFF`, ink `#191919`, muted `#606472`, line/border `#E5E5E5`, tile
  `#F5F5F5`, sale red `#F00633`, SuperDeals red `#FD384F`, green `#018942`,
  Choice yellow `#FBEA9C`, cream pill `#FFF6DD`, pink pill `#FEEBEB`, black
  pill buttons (`#181818` bg, white text). Stars black. Pills everywhere
  (radius 999px for buttons/inputs, 12px for product images). Footer white.
- Seller's own store in this demo is **Urban Thread Co.** (`sellerStoreId =
  "urban"`, Dhaka, Fashion & footwear, since 2018). Other Nook stores that
  appear as examples: Forma Supply (Chattogram, Accessories & beauty, since
  2020), Common Goods Studio (Dhaka, Tech & home, since 2019). Currency is
  always BDT (৳). Timezone Asia/Dhaka.
- Do not break existing behaviour: the live site stays up; existing
  localStorage keys keep their meaning; existing routes keep working.

## 0. Where things live today

| Piece | Location |
|---|---|
| Seller Center page | `public/market-assets/seller.js` — `sellerPage(params)`, `sellerEvent()`, `sellerSubmit()` |
| Route | `/commerce.html?view=seller&tab=<tab>` (unknown tab → `overview`) |
| Shell | `public/market-assets/suite.js` (`view === "seller"` toggles `seller-main` class) |
| Entry points | Header nav "Sell on Nook" (`storefront.js`), More menu, `commerce.html` footer "Seller Center" |
| Data helpers | `public/market-assets/suite-data.js` — `read`/`write` (`nook-market-` prefix), `recordId`, `cash()`, `stores`, `sellerStoreId`, `merchantListings()`, `promoFor()`, `returnStatuses`, `quoteStatus` |
| Buyer-facing store | `/commerce.html?view=store&id=<store>` (storefront preview), supplier directory `/commerce.html?view=suppliers` |
| Styles | `public/market-assets/suite.css` (`.seller-layout`, `.seller-sidebar`, `.metric-grid`, `.commerce-table`, `.trend`) |

Existing localStorage keys (keep, do not rename):
`seller-products`, `seller-stock`, `seller-order-status`, `seller-discounts`,
`seller-<tab>` generic records (drafts, collections, customers, marketing,
content, markets, online-store, pos, apps, settings, shipping, payments,
staff, domains), `orders`, `returns`, `quotes`, `checkout-preview`.

## 1. Current-state audit (what exists today)

Existing Seller Center tabs (sidebar groups in `seller.js`):
- **Store operations:** overview, orders, abandoned, drafts, returns,
  products, collections, inventory, customers
- **Growth:** analytics, marketing, discounts, content, markets
- **Sales channels:** online-store, pos, b2b, apps
- **Business settings:** finances, settings, shipping, payments, staff, domains

What already works:
- Overview: 4 metric cards (Total sales, Orders, Products, Quote requests)
  computed from real local orders; 7-day order-activity bar chart; "Store
  tasks" quick links; Recent orders (5).
- Orders: search by ID/destination, status filter (Unfulfilled / Processing /
  Shipped / Delivered), status change modal.
- Products: table (name, category, price, Active/Draft badge), Add/Edit
  product modal (name, department, price, description, units, photo picked
  from existing catalogue photos only, Draft/Published), View link.
- Inventory: SKU + available units, Adjust modal.
- Returns: table + approve/decline/receive flow with note to buyer.
- Discounts: create code (3–20 chars A–Z0–9-), %, minimum subtotal, activate
  at checkout; codes are honoured by `promoFor()` at checkout (plus built-in
  `NOOK10` = 10% off, cap ৳500).
- B2B: quote inbox (Request a Quote buyer flow) with offer form (unit price,
  quantity, lead time, notes) and status badges.
- Generic record CRUD (modal form + table) for: drafts, collections,
  customers, marketing, content, markets, online-store, pos, apps, settings,
  shipping, payments, staff, domains.
- Abandoned checkouts: latest `checkout-preview` shown with items/total.
- Admin search (`adminq`): searches nav, products, orders, quotes (max 30).
- Finances: stats + transactions table (demo orders only).

## 2. Gaps vs AliExpress seller capability (gap table)

| # | AliExpress seller capability | Nook today | Spec section |
|---|---|---|---|
| G1 | Seller registration / onboarding (account type, business info, store setup, payout account) | None — seller is implicitly Urban Thread Co., no flow at all | §3 |
| G2 | Dashboard: today's orders/sales/visitors, unshipped alert, account rating, balance, pending tasks (messages to answer) | Basic: 4 totals + 7-day bars only | §5 |
| G3 | Product add/edit: variants (size/color), multiple images, specs table, SEO title, shipping template, bulk upload (CSV), listing quality score | Name/price/desc/photo-pick only; no variants, no images, no bulk | §6 |
| G4 | Inventory: low-stock alerts, bulk stock update, warehouse/location | Per-item adjust only | §7 |
| G5 | Orders: more statuses (Awaiting payment, Awaiting shipment, Shipped, Delivered, Completed, Cancelled, Refund), tracking number, buyer message, print packing slip, bulk actions, export | 4 statuses, no tracking, no print/export | §8 |
| G6 | Returns & disputes: dispute centre, refund amounts, timelines | Returns only, no money amounts, no disputes | §9 |
| G7 | Promotions: store coupons, store-wide sale, bundle deals (e.g. 3 for ৳X), flash-deal nomination, coins, campaign join (sale events) | Discount codes only | §10 |
| G8 | Store management: logo/banner upload (from local image picker), store categories, announcement, store rating, followers, featured products | Name/headline/desc text only | §11 |
| G9 | Analytics: sales chart (7/30 days), visitors, conversion, top products, traffic sources, category performance | 7-day order bars only | §12 |
| G10 | Buyer messages inbox (reply, canned replies, response-time stat) | None (only "Contact supplier" button on buyer side) | §13 |
| G11 | Customers/CRM: segments, notes, order history per customer | Add-customer record only | §14 |
| G12 | Finances & payouts: available balance, pending, payout method (bKash/Nagad/bank), payout history, fee breakdown | Totals + order list only | §15 |
| G13 | Shipping: delivery templates (zone + rate + window), free-shipping threshold, tracking | One flat rate record only | §16 |
| G14 | Performance / seller rating: score, response rate, dispute rate, on-time shipping, badges | None | §17 |
| G15 | Notifications centre (orders, messages, returns, promotions) | None | §18 |
| G16 | Marketing: campaign builder with audience + budget, store ads (featured listing), social share | Campaign record only | §19 |
| G17 | Affiliate & partner programme (earn by referring sellers/buyers) | None | §20 |
| G18 | Settings: store profile, business info, notifications prefs, staff roles & permissions, domains | Partial (text records) | §21 |
| G19 | Seller help / learning (guides, policies, fees explained) | Footer help only | §22 |

## 3. Seller registration / onboarding (NEW)

**Route:** `/commerce.html?view=seller-register` (public, no sign-in).
**Entry points:** "Sell on Nook" nav link (when no store is registered in this
browser), Seller Center sidebar footer link "Open a store", footer
"Sell on Nook". If a store already exists (`nook-market-seller-profile`
present), "Sell on Nook" goes straight to Seller Center.
**Flow — FIVE steps (corrected 2026-11-27 from the live AliExpress seller
registration: AliExpress uses five steps, not four), progress pill on top
(1 Account → 2 Store type → 3 Agreement → 4 Store info → 5 Payout & setup).**
Each step validates before advancing; Back button keeps data; data saved to
localStorage on each step so a refresh resumes.

- **Step 1 — Account:** Full name (required), Email (required, email format),
  Phone (required, BD format `01XXXXXXXXX`, 11 digits), Password (required,
  min 8 chars, shown as dots; demo only — never sent anywhere, with the note
  "Demo only — this password is stored in your browser, never sent to a
  server"), Seller type (radio: Individual / Business).
- **Step 2 — Store type:** two types (Nook's own): **Nook Direct Store**
  (own warehouse + fast delivery, like AliExpress Direct) and **Marketplace
  Store** (standard, zero listing fee, low commission). Note under the choice:
  "Pick carefully — the wrong type may need a fresh application." Store type
  is stored on the profile and shown in the Seller Center.
- **Step 3 — Agreement:** the seller reads Nook's Seller Terms (short
  summary cards: fees, returns, prohibited items, payouts) and ticks "I have
  read and agree to Nook's Seller Terms" (required, links to the full terms
  in `/commerce.html?view=help`).
- **Step 4 — Store info (submitted for review):** Store name (required,
  3–40 chars, uniqueness checked against the 3 built-in stores +
  already-registered names; error "That store name is already taken"), Store
  URL slug (auto from name, editable, lowercase + hyphens only), Main
  department (select from 46 departments), City (select: Dhaka / Chattogram
  / Sylhet / Rajshahi / Khulna / Barishal / Rangpur / Mymensingh / Other
  district), Short description (max 200 chars), Business license upload
  (demo: file picker stored as a data URL, optional in this demo, labelled
  "For review — stored in your browser only"). Review summary card of all
  entered data with Edit links per section.
- **Step 5 — Payout & shop setup:** Payout method (radio: bKash / Nagad /
  Bank transfer). bKash/Nagad: mobile number (01XXXXXXXXX). Bank: bank name,
  account name, account number (digits only, 10–17). Note: "Payouts are
  simulated in this demo — no real money moves." Then shop setup checklist:
  publish your first product (link to Add product), choose a shipping
  template (select from §16), create your first store coupon (optional),
  turn on Nook Choice for eligible products (toggle). Button "Open my store".
- **On submit:** write `seller-profile` (see §24), create the store record so
  the new store appears in the supplier directory and storefront preview,
  redirect to `/commerce.html?view=seller&tab=overview` with toast "Welcome to
  Nook! Your store is live in this demo." Also seed the new store's dashboard
  with the standard mock data (§23) so no page is empty.
- **Demo note:** a dismissible banner on the register page: "Interactive demo —
  no real account is created."

## 4. Seller Center shell (REDESIGN of existing)

Keep the existing two-column layout (`.seller-layout`: sidebar + content) and
route pattern. Changes:
- **Sidebar header:** store avatar (initials in a black pill), store name,
  store rating stars (black) + "4.8 · 1,240 followers", link "View storefront ↗"
  (opens `/commerce.html?view=store&id=<store>`), and a "Switch store" link
  only when more than one registered store exists (demo: switches between
  Urban Thread Co. and the newly registered store).
- **Sidebar groups (new order):** Overview; **Selling** (Products, Inventory,
  Orders, Returns & disputes, Draft orders, Abandoned checkouts);
  **Customers** (Messages, Customers, Reviews); **Growth** (Analytics,
  Promotions, Marketing, Coupons, Campaigns, Affiliate); **Store** (Store
  profile, Store categories, Collections, Content, Markets); **Business**
  (Finances & payouts, Shipping, Payments, Performance, Staff, Domains,
  Settings); **Help** (Seller guides, Policies & fees). Keep every existing
  tab working at its old `tab=` id (back-compat); new tabs get new ids.
- **Top bar of content area:** page title + subtitle, "View marketplace ↗"
  link, bell icon with unread count (links to Notifications, §18), and the
  existing admin search (keep `adminq`, extend it to also search messages,
  coupons, and payouts).
- **Mobile:** sidebar collapses to a horizontal scrollable tab strip under the
  title (existing CSS pattern for narrow screens).

## 5. Dashboard / Overview (EXTEND existing `overview`)

Keep the 4 existing metric cards; add a second row of 4:
- **Today's sales** ৳ (sum of today's local orders; mock seed makes this
  non-zero), **Today's orders** (count), **Store visitors (today)** (mock,
  e.g. 1,284), **Available balance** ৳ (from Finances, §15).
Add, in order below the metrics:
1. **Alerts strip** (red/amber pills, only when true): "3 orders awaiting
   shipment", "2 buyer messages unanswered", "1 return request needs review",
   "2 products low on stock". Each is a link to the relevant tab.
2. **Sales chart** (CSS bars like the existing `.trend`, 14 days, toggle
   7 days / 14 days / 30 days — 30-day view aggregates the same seed data
   weekly). Bars black; today's bar red `#F00633`. Tooltip on hover shows
   date + ৳ amount.
3. **Two-column row:** (a) "Store tasks" quick links (existing, extend:
   Add product, Review orders, Answer messages, Create coupon, View payouts);
   (b) "Performance at a glance" card: seller rating 4.8/5 (black stars),
   Response rate 96%, On-time shipping 98%, Dispute rate 0.4% — each with a
   small progress bar (green `#018942` when good).
4. **Recent orders** (existing table, extend to show buyer city + status pill
   + "Manage" button; keep 5 rows) and **Top products this week** (3 rows:
   thumbnail, name, units sold, revenue) side by side.

## 6. Products (EXTEND existing `products`)

**List page** — keep the existing table, extend columns to: Product (thumb +
name + SKU), Category, Price (sale red if discounted, old price struck
through), Stock, Status (Active / Draft / Out of stock / Low stock),
Actions (Edit · View · Duplicate · Delete). Add above the table: search box
(name/SKU), category filter select, status filter select, sort select
(Newest / Price low→high / Price high→low / Best sellers), "Add product"
black pill button, "Bulk upload" button (opens §6.4), and a selection
checkbox column with a bulk bar (Publish / Draft / Delete selected).

**Add/Edit product modal** — extend the existing `seller-product-edit` form:
- Product name (required, max 120), Department (select, 46), Subcategory
  (select, from `taxonomy.js` subs of the chosen department).
- Price (BDT, required, 1–1,000,000), Compare-at / original price (optional;
  when higher than price, discount % is computed and shown in red).
- **Variants** (NEW): dynamic rows — Variant name (e.g. Size, Colour),
  options comma-separated (e.g. `S, M, L, XL` or `Black, White`). Up to 3
  variant types. Price adjustment per option is not needed in v1; stock is
  tracked per variant in §7. The buyer product page already renders
  `variantsFor()` for footwear/apparel — the new variants are stored in the
  product record and used by the product page when present.
- **Images** (NEW): photo picker from existing catalogue photos (keep current
  behaviour) PLUS "Upload image" — in this static demo, upload means: choose
  a file, read it as a data URL, store it in localStorage (cap: 5 images per
  product, max ~300 KB each; if the file is bigger, show "Image too large for
  the demo — pick a smaller file"). First image = cover. Reorder by drag
  handle (up/down buttons are fine) and remove button per image.
- Description (textarea, max 500 — keep), Specifications (NEW): key/value
  rows (e.g. Material: Cotton; Weight: 320 g) up to 8 rows, shown on the
  product page Specifications tab.
- Stock: Available units (number, 0–999,999) — per-variant stock when
  variants exist (a small table: variant → units).
- Shipping template (select from §16 templates, default "Standard — Dhaka
  ৳60 / Outside Dhaka ৳120").
- Listing status (Draft / Published), "Free shipping" toggle, "Choice" badge
  toggle (marks the product for the Choice strip; only when free shipping is
  on, like AliExpress Choice).
- **Listing quality score** (NEW, shown in the modal and list): computed from
  filled fields (title, 3+ images, description ≥ 50 chars, specs ≥ 3 rows,
  variants set) → "Good / Fair / Needs work" pill with a hint line
  ("Add 2 more photos to reach Good").
- Save → writes `seller-products` (existing schema, extended — see §24).
  Delete → confirm modal ("Delete this listing? This cannot be undone in
  this demo.") then removes it. Duplicate → copies the record with a new id
  and "(Copy)" in the name, status Draft.

**Bulk upload (NEW modal):** textarea for CSV (columns:
`name, department, price, original, stock, description`), "Download template"
link (generates a small CSV file in-browser), "Validate" step that lists rows
with errors (bad department, price ≤ 0) before "Import valid rows". Imported
rows become Draft listings. Also "Export products" button on the list page
(downloads current listings as CSV).

## 7. Inventory (EXTEND existing `inventory`)

Keep the existing table; add: Low-stock threshold per product (default 5,
editable inline), "Low stock" red badge when available ≤ threshold,
"Out of stock" grey badge at 0, bulk "Adjust stock" (set/add/subtract for
selected rows), and a "Stock history" modal per product (seeded mock entries:
"Order #… −2", "Restock +50", with dates). Per-variant stock table when a
product has variants. Filter: All / Low stock / Out of stock.

## 8. Orders (EXTEND existing `orders`)

**Statuses (extend the 4 existing):** Awaiting payment → Unfulfilled
(awaiting shipment) → Processing → Shipped → Delivered → Completed;
Cancelled; Refund requested. Keep the existing 4 as the fulfilment spine so
old data still renders; the new statuses are stored the same way in
`seller-order-status`. Cancelled/Refund orders are shown greyed with a
cancelled badge.
**List page:** keep search + status filter; add date-range filter (Today /
Last 7 days / Last 30 days / All), payment-method filter (bKash / Nagad /
COD / Card), and bulk actions (Mark shipped, Print packing slips, Export
CSV). Columns: Order, Buyer (name + city), Items (count + first item name),
Total, Payment, Status, Action.
**Order detail modal (NEW, via "Manage"):** buyer name/address/city/phone
(mock), item lines with variant + quantity + unit price, subtotal, shipping,
discount, total; payment method + transaction id (mock); **tracking number
field** (seller enters courier + tracking no., e.g. "Pathao — TRK88412093");
fulfilment timeline (Placed → Confirmed → Shipped → Delivered, with dates);
buttons: "Mark shipped" (asks for tracking no.), "Mark delivered",
"Message buyer" (opens §13 with the order attached), "Print packing slip"
(opens a printable view: store name, order id, buyer address, item list —
`window.print()`), "Cancel order" (with reason select: Out of stock /
Buyer requested / Address issue), "Issue refund" (opens §9 flow).
**Counts row** above the table: Awaiting shipment (n) · Shipped (n) ·
Delivered (n) · Cancelled (n).

## 9. Returns & disputes (EXTEND existing `returns`)

Keep the existing return review flow (Requested → Approved/Declined →
Received, note to buyer). Add per return: refund amount (auto = order total
of the returned items, editable), reason code (Damaged / Wrong item / Size
issue / Changed mind / Late delivery), buyer photo note ("Buyer attached 2
photos" mock label), and timeline. Add a second tab **Disputes**: list of
mock disputes (buyer opened a dispute, e.g. "Item not as described"), each
with status (Open / Under review / Resolved), the buyer message, seller
reply box, and "Offer partial refund" (amount field) / "Escalate to Nook"
buttons. A "Return policy" card at the top states the store's policy
(editable text, default: "7-day easy returns — buyer returns the item in
original condition; refund to the original payment method within 3 working
days.").

## 10. Promotions (EXTEND `discounts` + NEW tabs)

Keep the existing discount-code form/table. New structure — tab
`promotions` with 4 sub-sections (pill tabs inside the page):
1. **Coupons:** existing discount codes, plus per-coupon stats (Used n times,
   Total discount given ৳), validity dates (start/end date fields), usage
   limit, "Store coupon" vs "Product coupon" (product picker), and a
   "Share coupon" button (copies a short link `nook.example/coupon/CODE` —
   demo link, copies to clipboard).
2. **Store sale:** create a store-wide sale (name, % off, start/end,
   applies to: All products / Selected departments), shown as a red banner on
   the storefront while active.
3. **Bundle deals (NEW):** "Buy 2 get 10% off / Buy 3 get 15% off" — pick
   products, set tiers; shown on product pages as a "Bundle deal" tag (same
   pattern AliExpress uses) and on the cart.
4. **Flash deals & campaigns (NEW):** list of upcoming Nook sale events with
   join buttons and deadlines — seed: "Nook Big Sale — starts Dec 5, join by
   Dec 1", "Winter Fest — starts Dec 20, join by Dec 15", "SuperDeals Week —
   starts Jan 5, join by Dec 28". Joining a campaign lets the seller nominate
   up to 5 products with a campaign price; nominated products get a
   "SuperDeals" badge on the site while the event runs. Status pill per
   event: Open for nominations / Joined (n products) / Ended.
5. **Coins (NEW, small):** "Nook Coins" — buyers earn 1 coin per ৳100 spent
   at this store; seller sets the coin discount (e.g. 100 coins = ৳50 off)
   and sees coins issued/redeemed this month. Toggle on/off.

## 11. Store management (EXTEND `online-store` + NEW `store-profile`)

**Store profile page** (new tab `store-profile`, replaces/augments the
`online-store` record form):
- Store name (text), Store slug (read-only after registration), Headline,
  Description (textarea, max 500), City, "In business since" (year), Reply
  time (select: Within 1 hour / 6 hours / 12 hours / 24 hours).
- **Logo:** avatar picker — choose initials colour (black/red/green) or
  upload an image (same demo-upload rules as §6). Shown in the sidebar and
  storefront header.
- **Banner:** upload image (demo-upload) or pick from 3 built-in gradient
  banners (black, red `#F00633`, dark grey); preview shown at the top of the
  page. Banner appears on the buyer-facing storefront.
- **Announcement bar:** text shown at the top of the storefront (e.g.
  "Eid Sale — up to 40% off storewide"), with start/end dates and an
  enable toggle.
- **Store rating card:** 4.8 (black stars), 1,240 followers, 98% positive
  feedback — with a "Follow" preview. Follower count grows by the mock seed.
- **Featured products:** pick up to 4 listings to feature on the storefront
  top; "Top picks" on the storefront shows these first.
- **Store categories (NEW tab `store-categories`):** seller-defined groupings
  (e.g. "New In", "Under ৳1,000", "Best Sellers") — each is a name + product
  picker (multi-select from own listings); they render as chips on the
  storefront. This is separate from the marketplace departments.
- **Preview storefront** button (existing behaviour — keep).
- Keep the existing `collections` tab as-is (marketplace collections).

## 12. Analytics (EXTEND existing `analytics`)

Keep stats + 7-day bars. New layout, 3 blocks:
1. **Sales overview:** chart (CSS bars, 30 days, toggle 7/30/90 days),
   total sales, orders, average order value, conversion rate (orders ÷
   visitors), with "vs previous period" deltas in green/red.
2. **Top products table:** rank, product, units, revenue, conversion; and
   **Top categories** bar list (department → revenue share).
3. **Traffic:** visitors by source (Search / Homepage / Storefront / Social /
   Direct — mock percentages with horizontal bars), top search terms buyers
   used to find this store (mock list: "sneakers", "kurta", "watch", …).
All figures come from a seeded mock dataset (§23) combined with real local
orders, so the page is never empty.

## 13. Messages — buyer inbox (NEW tab `messages`)

- **List:** conversations (buyer avatar initial, name, order id chip, last
  message snippet, time, unread dot). Filter: All / Unread / Orders /
  Pre-sale questions. Search box.
- **Thread view:** message bubbles (buyer left, seller right, black pill for
  seller), order context card on top (product thumb, order id, total),
  reply box with "Send" (black pill), **canned replies** dropdown ("Thanks
  for reaching out — your order ships within 24 hours.", "Your tracking
  number is …", "Happy to help — could you share a photo?"), attach-photo
  button (demo: attaches a placeholder note, no real upload), and a
  "Response time" stat (avg 3h 12m) in the header.
- **Seed data:** 4 conversations (§23), 2 unread. Sending a reply stores it
  in `seller-messages`, marks the thread read, and updates the bell count.
- The buyer-side "Contact supplier" button (suppliers page) opens a
  compose box that creates a thread here (existing `message` action — wire
  it to this inbox).

## 14. Customers (EXTEND existing `customers`)

Keep add-customer record form. Add per-customer row: total orders, total
spent, last order date, segment badge (New / Regular / VIP — VIP when spent
≥ ৳20,000), notes field, and "View orders" (filters §8 by that buyer).
Seed 6 customers from the mock orders (§23).

## 15. Finances & payouts (EXTEND existing `finances`)

Keep stats + transactions. New structure:
- **Balance cards:** Available balance ৳ (ready to withdraw), Pending
  balance ৳ (orders not yet delivered/completed), This month's sales ৳,
  Nook fee this month ৳ (fee = 5% of sales, shown transparently with the
  note "Nook charges a 5% marketplace fee on completed orders. No listing
  fee.").
- **Withdraw button** (black pill) → modal: amount (max = available),
  payout method (from §3 registration, editable), "Request payout" → adds a
  "Pending" payout row, reduces available balance, toast "Payout requested —
  arrives in 1–2 working days (demo)".
- **Payout history table:** date, method (bKash/Nagad/Bank), amount, status
  (Completed / Pending / Failed), reference id (mock, e.g. `PY-2026-1142`).
- **Transactions table:** existing order-based list, plus fee column (5%)
  and net column; filter by This month / Last month / All; Export CSV.

## 16. Shipping & delivery (EXTEND existing `shipping`)

Replace the single-rate record with **shipping templates**:
- Template list: name, zones, rate, delivery window, free-shipping threshold.
  Seed: "Standard" (Dhaka ৳60, 1–2 days; Outside Dhaka ৳120, 2–4 days;
  free over ৳2,000), "Express" (Dhaka ৳120, same day; Outside Dhaka ৳200,
  1–2 days). Add/edit template modal: name, per-zone rows (zone select from
  `deliveryCities` + "Other district", rate, window text), free-shipping
  threshold (0 = never), default toggle.
- **Courier partners card:** mock list (Pathao, Steadfast, RedX) with
  "Connected" pills and per-order tracking link behaviour (§8).
- **Delivery settings:** handling time (select: Same day / 1 day / 2 days),
  "Ship from" city, note shown to buyers on product pages.

## 17. Performance (NEW tab `performance`)

- **Seller score card:** big number 96/100 with a ring/bar, grade "Excellent".
- **Metric rows** (each: value, target, bar, status pill): Order response
  rate 96% (target 90%), On-time shipping 98% (target 95%), Dispute rate
  0.4% (target < 1%), Cancellation rate 0.8% (target < 2%), Positive
  feedback 98% (target 95%), Listing quality 82% (target 80%).
- **Badges earned:** "Top Rated Seller" (gold/black pill), "Fast Shipper",
  "Choice Seller" — with the rule text under each ("Earned by keeping
  on-time shipping above 95% for 30 days").
- **Feedback list:** latest buyer reviews of the store (from the mock
  reviews in `suite-data.js` + seeded store reviews), with stars and reply
  box (seller reply stored in `seller-feedback-replies`).
- **Improvement tips** when a metric is below target (e.g. "Answer messages
  within 6 hours to lift your response rate").

## 18. Notifications (NEW tab `notifications`)

Bell in the content top bar shows the unread count. Page lists notifications
(newest first) grouped Today / Earlier: order placed, message received,
return requested, payout completed, campaign deadline, low stock. Each row:
icon, text, time, unread dot; click marks read and jumps to the relevant tab.
"Mark all read" button. Seed ~8 notifications (§23).

## 19. Marketing (EXTEND existing `marketing`)

Keep campaign records. Add: campaign type select (Featured listing /
Homepage banner / Search boost / Social post), audience (All shoppers /
Department followers / Past buyers), budget (BDT, min 500), duration
(start/end), status (Draft / Active / Paused / Ended), and a simple result
card per active campaign (impressions, clicks, orders — mock). A note:
"Promoted listings appear first in search results in this demo."

## 20. Affiliate & partners (NEW tab `affiliate`)

- **Nook Affiliate card:** "Earn ৳200 for every seller you refer who lists
  their first product" — referral link (copies to clipboard), referrals table
  (name, date, status: Signed up / First listing / Paid), total earned.
- **Partnerships card:** "Sell on Nook Business (B2B)" link to the existing
  `b2b` tab, and "Become a Nook Choice seller" application button (opens a
  short form: monthly sales, return rate → "Application received" state).

## 21. Settings, staff, domains (EXTEND existing)

- **Settings tab:** keep store identity fields; add: notification
  preferences (checkboxes: new order, new message, return request, payout,
  weekly summary), language (EN/বাংলা — follows existing store language),
  currency (BDT fixed, shown disabled), "Vacation mode" toggle (when on, the
  storefront shows "This store is on a short break — back on <date>" and
  listings are hidden from search).
- **Staff tab:** keep role records; add permission checkboxes per role
  (Orders, Products, Finances, Messages, Settings) and a note "Invitations
  are not sent in this demo."
- **Domains tab:** keep domain record; add status pill (Connected / Pending
  DNS) and "Use a Nook subdomain" option (`urban.nook.example`).
- **Payments tab:** keep method records; add payout method summary (from
  §3/§15) and "Nook fee: 5% of completed orders" info card.

## 22. Seller guides & policies (NEW tab `guides`)

Static help content (Nook's own words, short cards, no copied AliExpress
text): "How to list your first product", "Packing & shipping checklist",
"Fees on Nook (5% on completed orders, no listing fee)", "Return & refund
rules", "How payouts work (bKash / Nagad / bank, 1–2 working days)",
"Seller performance rules", "Contact Nook seller support" (opens a message
form that stores to `seller-support` and shows "We reply within 1 working
day (demo)").

## 23. Mock seed data (so no page is ever empty)

When a store is first registered (or on first Seller Center visit if no seed
exists), write these under the keys in §24. All BDT, Dhaka-based, plausible
and internally consistent (orders referenced by messages/returns/analytics
must exist).

- **Orders (12):** ids `NK-1001`…`NK-1012`, dates spread over the last 14
  days, buyers (e.g. Tanvir H. — Dhaka, Nusrat J. — Chattogram, Rafid K. —
  Sylhet, Mehjabin S. — Dhaka, Arif B. — Rajshahi, Sadia R. — Dhaka),
  1–3 items each from the 42-product catalogue + the seller's own listings,
  totals ৳668–৳14,380, payment mix (bKash 5, Nagad 3, COD 3, Card 1),
  statuses: 3 Unfulfilled, 2 Processing, 3 Shipped (with tracking numbers),
  3 Delivered, 1 Completed. Two of them are the existing local `orders` if
  present — seed only adds missing ids.
- **Messages (4 threads):** (1) Nusrat J. — "Is the kurta true to size?"
  (unread), order NK-1004; (2) Tanvir H. — "When will my order arrive?"
  (unread), order NK-1002; (3) Rafid K. — "Thanks, received in good
  condition." (read); (4) Sadia R. — "Do you have this in blue?" (read).
  Each thread 2–4 messages.
- **Returns (2):** order NK-1007, "Size issue", Requested, refund ৳1,992;
  order NK-1003, "Changed mind", Approved, refund ৳3,112.
- **Disputes (1):** order NK-1009, "Item not as described", Open, buyer
  message + seller reply box empty.
- **Payouts (4):** `PY-2026-1138` ৳18,400 bKash Completed Nov 20;
  `PY-2026-1140` ৳12,750 Nagad Completed Nov 24; `PY-2026-1141` ৳9,320
  bKash Pending Nov 26; plus the available/pending balances in §15.
- **Analytics (30 days):** daily sales ৳0–৳28,500 (weekends higher),
  visitors 400–1,900/day, top products: Puma Future Cat sneakers (38 sold),
  Diva embroidered kurta (27), Casio G-Shock (19); top search terms as in §12.
- **Notifications (8):** as listed in §18, timestamps within the last 3 days.
- **Coupons (2 existing-style):** `WELCOME10` 10% min ৳1,000, used 14×;
  `EID20` 20% min ৳3,000, used 6×.
- **Customers (6):** the six buyers above with order counts and totals.

## 24. Data model — localStorage keys

Prefix `nook-market-` (existing `read`/`write` in `suite-data.js`).

| Key | Contents |
|---|---|
| `seller-profile` (NEW) | `{ name, email, phone, type, storeName, slug, department, city, description, payoutMethod, payoutDetail, agreed, createdAt }` |
| `seller-store` (NEW) | Storefront extras: `{ logo, logoColor, banner, announcement, announcementUntil, featured: [ids], storeCategories: [{id,name,products:[]}], vacationUntil }` |
| `seller-products` (existing, extended) | Per listing: `{ id, name, category, subcategory, price, original, description, specs: [{k,v}], variants: [{name, options: []}], variantStock: { "Size:S": n }, photo, photos: [ids-or-dataurls], units, published, freeShipping, choice, shippingTemplate, createdAt }` |
| `seller-stock` (existing) | `{ [productId]: units }` + per-variant overrides in `seller-variant-stock` (NEW) |
| `seller-order-status` (existing) | `{ [orderId]: status }` — statuses per §8 |
| `seller-order-tracking` (NEW) | `{ [orderId]: { courier, tracking, shippedAt } }` |
| `seller-discounts` (existing) | Existing record shape + `{ start, end, limit, used, scope, productIds }` |
| `seller-promotions` (NEW) | `{ sales: [...], bundles: [...], campaigns: [{event, products: [{id, price}], status}] }` |
| `seller-messages` (NEW) | `[{ id, buyer, orderId, unread, messages: [{ from: "buyer"\|"seller", text, at }] }]` |
| `seller-returns` (NEW — supplements existing `returns`) | Refund amount + reason code stored on the existing return records |
| `seller-disputes` (NEW) | `[{ id, orderId, buyer, reason, status, messages: [...] }]` |
| `seller-payouts` (NEW) | `[{ id, method, amount, status, at, ref }]` |
| `seller-balance` (NEW) | `{ available, pending }` (recomputed from orders/payouts when possible) |
| `seller-notifications` (NEW) | `[{ id, text, tab, at, read }]` |
| `seller-analytics` (NEW) | `{ days: [{ date, sales, orders, visitors }] }` (30 days) |
| `seller-customers` (NEW) | `[{ name, city, orders, spent, lastOrder, segment, notes }]` |
| `seller-feedback-replies` (NEW) | `{ [reviewIndex]: reply }` |
| `seller-support` (NEW) | Support messages sent from §22 |
| `seller-affiliate` (NEW) | `{ code, referrals: [{ name, at, status }], earned }` |

Validation rules to reuse: `normalizePromoCode`/`validPromoCode` for codes;
price 1–1,000,000; units 0–999,999; phone `^01[3-9]\d{8}$`; slug
`^[a-z0-9-]+$`. All forms use the existing `suite-form` + `data-form`
pattern and `sellerSubmit()`; new `data-do` actions go through the existing
`sellerEvent()` dispatcher in `seller.js`.

## 25. Theme & UX rules for the build

- Reuse existing components: `.surface`, `.pad`, `.metric-grid`,
  `.commerce-table`, `.table-wrap`, `.solid` (black pill), `.quiet`,
  `.suite-badge` (`.red` for sale/alert), `.trend` bars, `.seller-layout`,
  modal `dialog#suite-dialog` + `sellerEvent`/`sellerSubmit`, toast via
  `notify()`. No new CSS file — extend `suite.css` / `storefront.css` only.
- Every number in BDT uses `cash()`; dates use `Asia/Dhaka` locale like the
  existing code.
- Every page: if its data is empty, show the existing `blank()` empty state
  with a CTA button to the action that fills it (e.g. empty products →
  "Add your first product"). Never show a blank white page.
- All copy in Nook's own words; no "AliExpress", "Choice" as a brand (the
  Choice *badge* concept is fine as a Nook feature labelled "Nook Choice"),
  no copied AliExpress help text.
- Accessibility: keep `aria-current="page"` on the active sidebar link,
  labels on all inputs, `role="img"` + `aria-label` on charts (existing
  pattern).

## 26. Build order (priority for the coordinator)

1. Registration flow (§3) + shell redesign (§4) + dashboard (§5).
2. Products incl. variants/images/bulk (§6) + Inventory (§7) + Orders
   incl. tracking/print (§8).
3. Promotions (§10) + Store management (§11) + Messages (§13).
4. Finances & payouts (§15) + Shipping templates (§16) + Returns &
   disputes (§9).
5. Analytics (§12) + Performance (§17) + Notifications (§18) + Customers
   (§14).
6. Marketing (§19) + Affiliate (§20) + Settings/staff/domains (§21) +
   Guides (§22) + seed data (§23).

## 27. Verification checklist (coordinator must confirm before calling it done)

- [ ] `node --check` passes on `seller.js` (and any touched JS).
- [ ] Every new tab renders at `/commerce.html?view=seller&tab=<id>` with
      HTTP 200; no missing-asset errors in the server log.
- [ ] Registration flow completes end-to-end in a fresh browser profile
      (clear localStorage first) and lands on the dashboard.
- [ ] Add product → appears in Products list, in search, and on the buyer
      product page when Published; Draft stays hidden from buyers.
- [ ] Create coupon → applies at demo checkout; bundle deal tag shows on
      product page; campaign nomination shows the SuperDeals badge.
- [ ] Order status change + tracking number persist after refresh; packing
      slip prints.
- [ ] Message reply persists; bell count drops; payout request reduces
      available balance and adds a Pending row.
- [ ] No page is empty on first visit (seed data loads).
- [ ] No AliExpress branding/text anywhere; all prices in ৳; no console
      errors on any seller tab.
