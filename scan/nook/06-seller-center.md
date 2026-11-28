# Nook Scan — 06 Seller Center + registration (worker 6)

- Slice owner: worker 6. Exclusive file edited: `public/market-assets/seller.js` only (1,794 → 1,888 lines). No other file touched, no git push, server never stopped/restarted by me.
- Method: read `seller.js` fully (all 1,794 lines, 3 passes); read `SELLER-SPEC.md` (§3, §5–§24); `curl` all 35 seller tabs + all 5 registration steps (all HTTP 200 — note the shell is client-rendered, so curl verifies the route/shell, not the rendered tab); traced every submit/event handler; ran a Node harness (`/tmp/seller-test.mjs`, stubs `localStorage`/`location`/`document`, imports the real `seller.js`) exercising 21 flows — 21/21 pass after fixes.
- Server note: the server briefly stopped answering during the tab sweep (~19:28 UTC 2026-11-27); the `nook-live-watchdog` cron restarted it at 19:28:24Z (`/tmp/nook-watchdog.log`). I did not restart it.
- Seed-data consistency: verified. 12 mock orders NK-1001–NK-1012, 4 payouts (PY-2026-1136…1141), 8 notifications, 4 message threads, 2 returns, 1 dispute, 2 coupons, 2 shipping templates, 30 analytics days, 6 customers all cross-reference consistently (order IDs, buyer names, amounts). Inconsistencies found were display/logic bugs, fixed below — not seed typos.

## Found — all issues (25 fixed in seller.js, 15 remaining, 5 shared-file proposals)

| # | Issue | Severity | File / line (at find time) |
|---|---|---|---|
| F1 | Dashboard `stats()` computed Total sales/Orders from buyer-placed local orders only (`orderData()`), while the same page's "Today's sales" used all orders incl. seeded mocks — fresh browser showed ৳0 sales / 0 orders next to real-looking today's figures | Major | seller.js `stats()` (~L467) |
| F2 | Dashboard "Products" counted `listings().length` = all 72+ catalogue products, while the Products tab showed the seller's own listings (0 on a fresh browser) | Major | seller.js `stats()` (~L467) |
| F3 | Registration checked store-name uniqueness but NOT slug uniqueness: slug `urban` (or any base-store id) was accepted, colliding with the base store in every id-based lookup | Major | seller.js `sellerSubmit` step 4 (~L1440) |
| F4 | Deep-linking straight to `?view=seller-register&step=5` + submit created a store from an empty draft (no name/email/phone/store info) | Major | seller.js `sellerSubmit` step 5 (~L1452) |
| F5 | "Open dispute" on a buyer-opened dispute (`DSP-B-<order>`, from the `disputes` key) did nothing — `seller-dispute` only searched seeded `seller-disputes`, so the button was dead; reply/refund/escalate also ignored them | Major | seller.js `sellerEvent` (~L1171), `sellerSubmit` (~L1520) |
| F6 | Stock History showed fabricated default entries ("Restock +50", "Order NK-1006 −2") for products with no recorded history — fake data presented as real | Major | seller.js `sellerEvent` seller-stock-history (~L1250) |
| F7 | Notifications bell/badge counted unread messages + unread notifications (e.g. 6) while the Notifications tab only lists notifications (4 unread) | Minor | seller.js `sellerPage` (~L380) |
| F8 | Overview low-stock alert used hardcoded threshold 5 and counted out-of-stock (0) as low, ignoring per-product thresholds set in Inventory | Minor | seller.js `overviewPage` (~L493) |
| F9 | Orders summary line showed only 4 of the 9 statuses (no Awaiting payment / Processing / Completed / Refund requested / Returned) | Minor | seller.js `ordersPage` (~L600) |
| F10 | Order timeline bolded "Placed" as the current step for Cancelled / Refund requested / Returned orders | Minor | seller.js `orderDetailHTML` (~L640) |
| F11 | Disputes "open" count and red badge only matched status `Open`, missing buyer disputes whose status is `Opened` | Minor | seller.js `returnsPage` (~L657) |
| F12 | Coupon edit modal's Scope select never marked the stored scope selected — editing a Product coupon silently showed Store coupon | Minor | seller.js `sellerEvent` seller-coupon-edit (~L1330) |
| F13 | Bulk-upload modal promised "Rows with errors are listed before import" — errors were only counted in a toast, never listed | Minor | seller.js `sellerEvent` seller-bulk-upload (~L1240) |
| F14 | Bulk CSV department match was case-sensitive: template value `Women` (or any capitalisation) failed as an error row | Minor | seller.js `sellerSubmit` seller-bulk-import (~L1560) |
| F15 | Product modal subcategory list is built for the department shown at open; switching department left a stale subcategory saved under the wrong department | Minor | seller.js `productEditModal` + `sellerSubmit` seller-product (~L1107/L1540) |
| F16 | "Mark delivered" worked from any status (Unfulfilled → Delivered with no shipment) | Minor | seller.js `sellerEvent` seller-deliver (~L1290) |
| F17 | "Cancel order" worked for Delivered / Completed / Returned orders | Minor | seller.js `sellerEvent` seller-cancel-order + `sellerSubmit` seller-cancel (~L1300/L1620) |
| F18 | Refund amount could exceed the order total (max ৳1,000,000, no check); the created return always recorded reason "Changed mind" regardless of the real reason | Minor | seller.js `sellerSubmit` seller-refund (~L1630) |
| F19 | Return decision on a buyer-initiated local return updated status/note but never the refund amount (seeded returns did update it) | Minor | seller.js `sellerSubmit` seller-return (~L1500) |
| F20 | Store sale accepted end date before start date | Minor | seller.js `sellerSubmit` seller-sale (~L1670) |
| F21 | Campaign nomination silently skipped a checked product with no/invalid campaign price instead of telling the seller | Minor | seller.js `sellerSubmit` seller-campaign-nominate (~L1690) |
| F22 | Analytics "Last 90 days" label (and chart aria-label) with only 30 days of seeded data | Minor | seller.js `analyticsPage` (~L758) |
| F23 | Step-5 shipping-template choice was discarded — the store always kept the seeded Standard default | Minor | seller.js `sellerSubmit` step 5 (~L1470) |
| F24 | Step-5 `choiceOn` was discarded (never stored/used); `firstCoupon`/`choiceOn` checkboxes went stale — unchecking after an earlier visit left the old "on" in the draft, so a coupon could be created after being unchecked | Minor | seller.js register step 5 (~L454/L1468) |
| F25 | Step-4 department select had no option selected when the draft had none (relied on browser first-option behaviour) | Minor | seller.js `sellerRegisterPage` step 4 (~L440) |
| R1 | Hardcoded demo figures with no data source: sidebar "★ 4.8 · 1,240 followers" for every store incl. brand-new (L384); Performance page score 96 + all metrics/badges; overview "Performance at a glance"; Messages "Avg response 3h 12m" (L792); Coins "1,240 issued · 380 redeemed" (L717); new Active campaign fake results 1240 views / 86 clicks / 7 orders; store-profile rating card "4.8 · 1,240 · 98%" (L742) | Minor/design | seller.js (as noted) |
| R2 | Campaign event dates hardcoded (Nook Big Sale Dec 5 / join by Dec 1, Winter Fest Dec 20, SuperDeals Jan 5, L703) — go stale after December | Minor | seller.js L703 |
| R3 | Affiliate code `NOOK-UT-2026` hardcoded for every store incl. newly registered (L286, L907); referral/coupon links use placeholder `nook.example` | Minor/design | seller.js L286/L907 |
| R4 | DS Centre analysis picker limited to first 60 catalogue products | Minor | seller.js `dsCentrePage` |
| R5 | Bundle / store-category / featured-product pickers limited to first 10–12 seller listings | Minor | seller.js promotions/store-profile |
| R6 | Product modal silently drops Nook Choice when free shipping is off, silently zeroes compare-at price when ≤ price, Duplicate does not copy variant stock, units hidden when editing (stock only via Inventory) | Minor | seller.js `productEditModal` / `sellerSubmit` |
| R7 | Generic record tabs (drafts, collections, content, markets, pos, apps, settings, shipping, payments, staff, domains) always show "Local draft" — no Active flag in the form; staff has Edit but no Delete | Minor | seller.js `records()` / `configurations` |
| R8 | Customers list never grows with new local orders (seeded from the 6 BUYERS only) | Minor | seller.js `seedAll` / `customersPage` |
| R9 | Finances "Nook fee this month (5%)" is 5% of synthetic analytics sales and does not reconcile with the per-order fees in the Transactions table | Minor | seller.js `financesPage` |
| R10 | Registration has no email-uniqueness check across stores; password is stored plaintext in the localStorage draft (UI already discloses "demo only") | Minor | seller.js `sellerSubmit` step 1/5 |
| R11 | Analytics top products / categories / search terms / traffic sources are marketplace-wide or hardcoded, not this seller's | Minor/design | seller.js `analyticsPage` |
| R12 | Store-sale scope select uses department labels (first 12 only) as values | Minor | seller.js `sellerEvent` seller-sale-new |
| R13 | "Mark all read" also clears unread flags on message threads, beyond notifications | Minor | seller.js `sellerEvent` seller-mark-all-read |
| R14 | Overview "Top products this week" is marketplace-wide catalogue bestsellers, not the seller's | Minor/design | seller.js `overviewPage` |
| R15 | Store-profile "in business since" year input hardcodes max 2026 | Trivial | seller.js `storeProfilePage` |

## Fixed (all in seller.js; verified by Node harness 21/21 + `node --check` + curl 200)

| # | Fix | Where |
|---|---|---|
| F1+F2 | `stats()` now uses `allOrders()` (seeded + local) for Total sales/Orders and `sellerListings().length` for Products — dashboard now agrees with its own tabs | `stats()` |
| F3 | New `slugIsTaken()` helper: slug checked against base-store ids/slugs + registered ids/slugs, in step 4 and step 5 | L180, step 4, step 5 |
| F4 | Step 5 now re-validates steps 1–4 (name/email/BD phone/store type/agreement/store name/slug + slug uniqueness) before creating anything | step 5 guard |
| F5 | New `buyerDisputeById()` helper; `seller-dispute` opens buyer disputes, and reply / partial-refund / escalate all write back to the `disputes` key (`sellerReply`, `refundOffered`, status transitions) and show them in the modal | L1088, `sellerEvent`, `sellerSubmit` |
| F6 | Stock History shows `blank("stock history")` when no history is recorded — no fabricated entries | `sellerEvent` seller-stock-history |
| F7 | Bell/badge now count unread *notifications* only (messages keep their own ●) | `sellerPage` (removed `unreadCount()`) |
| F8 | Low-stock alert uses per-product thresholds and excludes out-of-stock | `overviewPage` |
| F9 | Orders summary line lists all 9 statuses with counts | `ordersPage` |
| F10 | Timeline maps Cancelled / Refund requested / Returned to -1 (no step bolded) | `orderDetailHTML` |
| F11 | Open-dispute count + red badge match both `Open` and `Opened` | `returnsPage` |
| F12 | Coupon Scope select marks the stored scope selected | `sellerEvent` seller-coupon-edit |
| F13 | Bulk-upload copy corrected: errors are skipped and counted, not "listed before import" | `sellerEvent` seller-bulk-upload |
| F14 | Bulk CSV department matched case-insensitively, stored as the canonical key | `sellerSubmit` seller-bulk-import |
| F15 | Product submit drops a subcategory that is not in the chosen department's list | `sellerSubmit` seller-product |
| F16 | "Mark delivered" blocked unless the order is Shipped | `sellerEvent` seller-deliver |
| F17 | Cancel blocked (modal + submit) for Delivered / Completed / Returned | `sellerEvent` + `sellerSubmit` seller-cancel |
| F18 | Refund capped at the order total (with a specific message); refund modal has a Reason select and the chosen reason is recorded | `sellerEvent` seller-refund-order, `sellerSubmit` seller-refund |
| F19 | Local-return decisions now update the refund amount too | `sellerSubmit` seller-return |
| F20 | Sale rejected when end date is before start date | `sellerSubmit` seller-sale |
| F21 | Campaign nomination with a checked product but no valid price now notifies and aborts instead of silently skipping | `sellerSubmit` seller-campaign-nominate |
| F22 | Analytics labels use the actual days of data (`shownDays`) instead of the requested 90 | `analyticsPage` |
| F23 | Step-5 shipping template is applied as the store default | step 5, after `seedAll()` |
| F24 | Step 5 normalises `firstCoupon`/`choiceOn` from the actual submission (no stale "on"); `choiceOn` is persisted in the profile and pre-checks the Choice box for new products | step 5, `productEditModal` |
| F25 | Step-4 department select defaults to the first department when the draft has none | `sellerRegisterPage` step 4 |
| +P1a | New/edited products and bulk-import rows are stamped `seller: <active store id>` (previously no seller was recorded) — the seller.js half of shared proposal P1 | `sellerSubmit` seller-product, seller-bulk-import |

## Remaining items (not fixed, with why)

- R1–R15 above. All are minor/design or accepted demo constraints: R1/R11/R14 need real telemetry that does not exist in this frontend-only demo (inventing it would be fake backend data); R2/R15 are date constants that need a calendar decision, not a code fix; R3 uses the demo placeholder domain consistently everywhere; R4/R5/R12 are arbitrary picker caps, harmless at current listing counts; R6/R7 are UX gaps with no broken flow; R8/R9 are seed/synthetic-data scope choices; R10 is the documented demo-only storage model; R13 is arguably intended behaviour.
- No critical or major issue remains in seller.js itself. The one remaining major is P1 (shared file, below).

## Shared-file fix proposals (NOT edited — outside my exclusive ownership)

### P1 — MAJOR: seller products are attributed to Urban Thread Co., new stores' storefronts stay empty
`public/market-assets/suite-data.js` L55–64 (`merchantListings()`), verified against `suite.js` L703–713 (`storePage()` filters `products` by `storeFor(x).id === merchant.id`) and `storefront.js` storefront grid.
- Old (`suite-data.js` L60):
  ```
        seller: sellerStoreId,
  ```
- New:
  ```
        seller: entry.seller ?? sellerStoreId,
  ```
- Why: `merchantListings()` overwrites the seller on every seller product with the constant `"urban"`. The seller.js half is done (products now stamped `seller: <active store id>`); until this line changes, a newly registered store resolves to its storefront (suite.js L54–58 already handles that) but its grid is always empty and its published products sell under Urban Thread Co.'s name. Also affects Ad labels (P2) and `STORE_COUPONS`.

### P2 — MINOR: Ad-label check is implicit and hardcoded to Urban
`public/market-assets/suite.js` L219–221 (`isPromoted()`). It works today only because `saveMarketingCampaigns()` archives non-Active campaigns elsewhere, and only for store id `"urban"`.
- Old:
  ```
  function isPromoted(entry) {
    return read("seller-marketing", []).length > 0 && storeFor(entry).id === "urban";
  }
  ```
- New:
  ```
  function isPromoted(entry) {
    return read("seller-marketing", []).some((c) => c.status === "Active") && storeFor(entry).id === read("seller-active-store", "urban");
  }
  ```
- Why: explicit status check survives any future write path that puts a Draft/Paused campaign in `seller-marketing`; active-store scoping follows P1 so a registered store's own campaign labels its own listings.

### P3 — MINOR: "Sell on Nook" never routes new visitors to registration (SELLER-SPEC §3)
`public/market-assets/storefront.js` L71 and L126; `public/commerce.html` L23 (footer). All three always link `?view=seller`. Spec: with no `seller-profile` in the browser the link should go to `?view=seller-register`; with one, straight to Seller Center.
- Old (`storefront.js` L71):
  ```
    ["Sell on Nook", url("seller")],
  ```
- New:
  ```
    ["Sell on Nook", read("seller-profile", null) ? url("seller") : url("seller-register")],
  ```
- Same change at `storefront.js` L126 (`<a href="${url("seller")}" class="market-sell">` → href computed the same way) and `commerce.html` L23 (footer link; needs the same conditional — that file is static HTML, so the conditional belongs in the footer render, not the raw anchor, or the footer link should point at `seller-register` and let the register page redirect existing sellers — lead's call).

### P4 — MINOR: renamed store does not update the sidebar until full reload
`public/market-assets/suite-data.js` L40–47: `stores` is computed once at module load from the `seller-online-store` record, so after saving a new name in Store profile / Settings, `paint()` re-reads a stale module-level const.
- Old (L40–41):
  ```
  export const stores = baseStores.map((store) =>
    store.id === sellerStoreId && storefront
  ```
- New: export a function instead, e.g. `export const getStores = () => baseStores.map((store) => { const front = read("seller-online-store", [])[0]; return store.id === sellerStoreId && front ? { ...store, name: front.f0 || store.name, headline: front.f1, description: front.f2 } : store; });` and have `seller.js` (`activeStore()`) and `suite.js` call it per render. (Larger refactor — lead's call; cosmetic only, a reload fixes it today.)

### P5 — MINOR: new stores get no PDP store-coupon line
`public/market-assets/suite.js` L77–81 `STORE_COUPONS` only lists urban/forma/common, and L212 shows that card on product pages. A registered store's WELCOME10 (created by registration) is honoured at checkout via `seller-discounts` but never displayed on its product pages.
- Old (L77–81):
  ```
  const STORE_COUPONS = {
    urban: { code: "URBAN5", percent: 5, min: 1000, source: "Urban Thread Co." },
    forma: { code: "FORMA8", percent: 8, min: 1500, source: "Forma Supply" },
    common: { code: "COMMON5", percent: 5, min: 1000, source: "Common Goods Studio" },
  ```
- New: derive the PDP coupon from `read("seller-discounts", [])` for the active store (first active code → `{ code, percent, min, source: <store name> }`), falling back to the static map for the three base stores.

## Cross-slice re-verification (read-only, no edits)
- Storefront slice: `suite.js` L48–58 registered-store merchant lookup and L91 supplier ids are intact; `storefrontPageHTML` renders a registered store (empty grid until P1 lands — see above). Ad-label wiring (`suite.js` L219–221) intact — finding recorded as P2. No other slice's files edited; sibling workers' mtimes on other files during this session are not mine.

## Verification summary
- `node --check public/market-assets/seller.js` — pass.
- Node harness `/tmp/seller-test.mjs` (21 checks: step-5 deep-link guard, slug `urban` rejection, duplicate name, happy-path registration + Express default + choiceOn + first coupon, stale-checkbox behaviour, buyer-dispute open/reply/refund, refund cap + reason, cancel/delivered guards, sale date validation, campaign price validation, bulk CSV case-insensitive department, stale subcategory drop, product seller stamp) — **21/21 pass**.
- curl: `/` 200; all 35 seller tabs 200; all 5 register steps 200 (shell only — pages are client-rendered).
