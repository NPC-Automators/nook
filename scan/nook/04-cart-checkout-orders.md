# Nook Scan — Worker 4: Cart + Checkout + Orders

- **Slice:** cart → checkout (coupons, wallet, coins, shipping) → order placed → orders list → tracking → returns → disputes, incl. Confirm delivery, empty cart, summary panel, More-to-love.
- **Date:** 2026-11-28. **Server:** live throughout (pid 3037, `node server.mjs`); never stopped/restarted. One transient batch of curl `000`s mid-scan; re-check passed — server was up the whole time (watchdog untouched).
- **Ownership:** I edited ONLY `public/market-assets/suite-data.js`. `public/commerce.html` is a bare shell (40 lines, no cart markup lives in it) — nothing to fix there for cart views. Almost all cart/checkout/orders logic lives in `public/market-assets/suite.js`, which is **not mine** — every issue there is delivered below as an exact fix proposal (file / line / old / new) for the lead to apply. Nothing was pushed (no git push, ever). Frontend only; payments stay mock/demo.
- **Method:** read `suite-data.js` (1671 lines) and `suite.js` cart/checkout/orders paths (lines 41–260, 740–1010, 1100–1618) end to end; cross-checked `catalog.js` (91 products, 10 product coupons, 45 free-shipping, 3× maxPerShopper=1), `discovery.js` (`stockFor`/`available`), `storefront.js` (`deliveryCities`), `seller.js` (returns/disputes/order-status side), `suite.css` (cart/checkout classes), `GAPLIST.md`/`FEATURE-MAP.md` (known 3C claims re-verified, not re-listed as new). Verified arithmetic by re-running the code's own formulas in node and by importing `suite-data.js` in node with a localStorage stub. `node --check` clean; all routes curl 200 (see Verification).

## Found issues

Severity: C = critical (wrong money / broken promise), M = major (flow broken or misleading), m = minor, d = design/theme.

| # | Severity | Issue | File / line |
|---|---|---|---|
| C1 | Critical | **Stacked coupons can drive the order total negative.** `appliedDiscount()` sums each coupon on the full subtotal with no cap vs subtotal; `coinsDiscount()` goes negative when discount > subtotal, so coins *add* to the total. Simulated with the code's own formulas: sub ৳700 + NOTE500+DRILL500+BLOCKS300 (৳1,300 off) → total **−৳540** (no coins) / **−৳240** (1,000 coins on). Even 2 coupons: sub ৳700, ৳800 off → coins −৳50, total ৳10. No clamp anywhere (preview, live total, stored order). | `suite.js:166-174` (`couponDiscountFor`/`appliedDiscount`), `:142-145` (`coinsDiscount`), `:796` (preview total), `:1488` (live total), `:1597` (order total), `:853` (initial total) |
| C2 | Critical | **Free-shipping bar lies.** Cart promises "You've unlocked free shipping on this order" at subtotal ≥ ৳1,500, but `checkoutShipFee()` never applies the ৳1,500 threshold — checkout still charges ৳60/৳120 unless *every* item has `freeShipping`. The threshold exists only as cart-page display. Also the bar says "Add ৳X more for free shipping" even when all items already ship free. | `suite.js:76` (threshold), `:743-757` (bar), `:124-130` (`checkoutShipFee`), `:111-118` (`shipOptionsFor`) |
| C3 | Critical | **Coupons are unscoped — any code discounts any cart.** Product coupons (10 codes, ৳100–500 off, no minimum) and store coupons (URBAN5/FORMA8/COMMON5) are checked only against whole-cart subtotal. NOTE500 gives ৳500 off a cart that doesn't contain that phone; URBAN5 applies to a Forma-only cart. Seller discounts likewise apply to all stores' items. | `suite.js:158-174` (`allCoupons`/`couponDiscountFor`/`appliedDiscount`) |
| M1 | Major | **Cart qty input ignores maxPerShopper.** Input `max` attr is correct, but the change handler clamps to 1–99, so a max-1 item can be set to 99 in the cart and is only rejected at checkout (dead end). Affects 3 products: `f9204` Puma Future Cat sneakers, `f20099` Diva embroidered kurta, `n44` SkillNest design course (all max 1). PDP add-to-cart, quick-add and move-to-cart all clamp correctly — only this handler is wrong. | `suite.js:1449-1453` (handler) vs `:760` (input `max`), `:57-61` (cart load filter allows ≤99 regardless of max) |
| M2 | Major | **Advertised bundle / SuperDeals prices are never charged.** `bundleTag` promises "buy N for ৳X each" and SuperDeals nominations carry a campaign price, but `subtotal()` and every total use full catalog price. Catalog `bundle: {qty, unit}` on 7 products is also never read (`bundleFor` only looks at seller-created bundles). | `suite.js:773-774` (`subtotal`), `:796`, `:1597`; `suite-data.js:127-148` (`bundleFor`/`bundleUnitPrice` display-only); `seller.js:1335-1336,1747` (campaign price stored, never consumed) |
| M3 | Major | **Order record drops recipient name + address; checkout has no phone field.** Order stores only `city`. Orders page therefore can't show who/where it ships to. For COD in Bangladesh a phone number is essential and the form has only recipient / city / address. | `suite.js:853` (form), `:1588-1599` (order literal), `:856-895` (orders page) |
| M4 | Major | **Tracking timeline is wrong for most real statuses.** `steps.indexOf(status)` is −1 for Cancelled / Completed / Refund requested / Returned / Awaiting payment, clamped to 0, so a cancelled/completed order shows "Order placed" as the current step. "Completed" orders also lose Confirm-delivery and Review buttons (`isDelivered` is only `status === "Delivered"`). | `suite.js:1408-1422` (track modal), `:882-890` (`isDelivered`) |
| M5 | Major | **Buyer/seller status vocabulary mismatch.** New order shows "Order placed" to the buyer but "Unfulfilled" to the seller for the same order (different defaults). | `suite.js:882` (`?? "Order placed"`) vs `seller.js:33-34,134` (`FULFILLMENT[0] = "Unfulfilled"`) |
| M6 | Major | **Buyer-opened disputes are a dead end on the seller side.** Seller "Open dispute" looks only in `seller-disputes`; buyer disputes (`DSP-B-<order>`) fall through to `showForm`, which has no such action — button does nothing, so no reply / partial refund / escalation is possible for a real buyer dispute. The seller open-dispute count also filters `status === "Open"` while buyer disputes carry `"Opened"`, so it reads 0. | `suite.js:1518-1522` (buyer status `"Opened"`), `seller.js:1151-1157` (lookup), `:657` (buyer mapping), `:661-662` (count) |
| M7 | Major | **Seller-set refund on a buyer return is silently discarded.** The seller-return submit saves `refund` for seeded `seller-returns` but the buyer-`returns` branch saves status + note only — the refund amount typed in the modal vanishes. | `seller.js:1482-1494` (line 1493 drops `refund`) |
| M8 | Major | **Applying a clipped coupon on the checkout page reloads the page and wipes typed shipping details.** `apply-coupon` always does `location.href = url("checkout")`, even when already on checkout. Same for the clipped-coupon chips in the checkout summary. | `suite.js:1250-1256`, `:853` (clipped chips) |
| M9 | Major | **No order confirmation.** After placing an order the user is dumped on the orders list with no confirmation screen, toast, or highlighted order number — the only feedback is the new row in the list. | `suite.js:1608` (`location.href = url("orders")`) |
| M10 | Major | **"Extra 1% off with coins" on Choice cards is unimplemented.** The claim renders on every Choice card, but `coinsDiscount()` has no Choice bonus — the discount a buyer actually gets is identical with or without Choice items. | `suite.js:222` (also `market.js:434`, `storefront.js:424` — other slices' files, same claim) |
| M11 | Major | **Delivery ETA contradicts itself.** Product/cart text says "Estimated 2–4 days" (Dhaka) while checkout ship options and `deliveryRange()` say 3–5 days (5–7 outside Dhaka vs 3–6 in `deliveryText`). | `suite.js:776-779` (`deliveryText`) vs `:105-118` (`deliveryRange`/`shipOptionsFor`) |
| M12 | Major | **Ship-option fee/ETA labels go stale when the city changes.** The radio labels render once from the header city; `refreshCheckoutTotal()` updates only the amounts, so after switching city the labels show the old city's fees/ETAs while the total uses the new city. | `suite.js:853` (labels), `:1475-1492` (`refreshCheckoutTotal`), `:1462` (city change handler) |
| M13 | Major | **Unavailable items sit in the cart counted in the subtotal.** Cart marks them "· Unavailable" but still totals them and offers Proceed to checkout; the first block is the checkout error page, which has no remove action — the user must go back to the cart. | `suite.js:760` (line), `:773-774` (subtotal), `:804-815` + `:821-841` (checkout block with no remedy) |
| M14 | Major | **"Move to cart" falsely confirms for unavailable items.** The success toast fires outside the `available()` guard, so a saved-for-later item that is now out of stock is silently dropped from Saved-for-later while the user is told "Moved back to cart". Move-to-cart also always resets qty to 1, losing the original qty. | `suite.js:1279-1294` |
| M15 | Major | **Checkout summary has no Subtotal row.** Item lines, then Delivery / Discount / Coins / Total — the buyer must sum the lines mentally to check the total. | `suite.js:853` (order-summary aside) |
| M16 | Major | **Applied coupons are never re-validated.** `appliedCoupons` loads from storage unfiltered: a deactivated seller discount or removed product coupon still counts toward the 3-stack, renders "−৳0", and is recorded on the order. `apply-coupon` (clip/wallet path) doesn't check the code exists at all, unlike the promo-code form. | `suite.js:84-87` (load), `:1250-1256` (apply), `:1598` (`coupon` recorded) |
| M17 | Major | **Returns are whole-order, reason-only, and ungated.** No item selection, no buyer note/photo field (yet the returns tab and seller modal render `r.note`/`r.photos` the buyer can never set), no refund amount; a return can be requested on an undelivered or cancelled order; only one return per order ever (button replaced by a link after the first). | `suite.js:1197-1202` (return modal), `:1562-1567` (submit), `:885-895` (order buttons / returns tab) |
| M18 | Major | **Order list shows no date and no price breakdown.** `createdAt` is stored but never rendered; no subtotal / shipping / discount rows per order, so a buyer can't verify what was paid for what. The "Review purchased items" link covers only the first item of the order. | `suite.js:856-895` (order card), `:1591` (`createdAt` stored) |
| m1 | Minor | Free-ship progress % uses pre-discount subtotal, and the bar is cart-wide while AliExpress free shipping is per-store/per-item. | `suite.js:743-744` |
| m2 | Minor | Coupons wallet shows only the first 12 coupons (`slice(0, 12)`); NOOK10's ৳500 cap is never shown to the user. | `suite.js:921`, `:919-926` |
| m3 | Minor | Empty-cart primary CTA is a fake "Sign in" (no account exists in this demo — the page itself admits it one line below). "Explore items" should be primary. | `suite.js:766` |
| m4 | Minor | Order status badge is red (`"red"` style) for every status, including Delivered — red reads as sale/alert, not success. | `suite.js:885` |
| m5 | Minor | Dispute `details` are stored but never shown on the buyer's returns tab (only reason · date). | `suite.js:873-880` |
| m6 | Minor | Return records carry no timestamp, so the returns tab can't show when a return was requested. | `suite.js:1562-1567` |
| m7 | Minor | Buy-Now with an invalid variant name silently drops the variant (falls back to the plain product id). | `suite.js:822-833` (`cartKey` fallback) |
| m8 | Minor | A `checkout-preview` record is written on every checkout paint/refresh with no expiry or cleanup; stale previews linger in localStorage. | `suite.js:785-803`, `:1492` |
| m9 | Minor | Dead legacy `coupon` variable in `suite.js` (`couponValue` delegates to `appliedDiscount`); assignments to it do nothing. | `suite.js:70-72` + assignments |
| m10 | Minor | Cart heading counts units as "items"; no +/− steppers on qty; no select-items / partial checkout and no clear-cart (AliExpress has all three). | `suite.js:741`, `:760` |
| m11 | Minor | No reorder / Buy-again button on orders (already noted open in GAPLIST — still open). | `suite.js:856-895` |
| m12 | Minor | PDP ship-option buttons set the global `shipOption` without updating the "Shipping from ৳X" fee line next to them. | `suite.js:468-470` (`shipOptionsHTML`) |
| m13 | Minor | Buyer dispute reasons have no partial-refund option; partial refund exists only seller-side and only for seeded disputes (see M6). | `suite.js:1204-1213` |
| m14 | Minor | `checkoutStockIssue` aggregates units across variants (correct) but the error names the product only, not the variant. | `suite.js:804-815` |
| m15 | Minor | `commerce.html` has no `<noscript>` fallback — the whole app renders blank with JS disabled — and a static `<title>` until `paint()` runs. (Owned file, but no cart markup lives in it; nothing cart-specific to fix.) | `commerce.html:1-40` |
| F-a | Major (fixed) | **`promoFor()` was wrong/incomplete/NaN-unsafe.** Returned `{percent, minimum, cap}` — wrong key (`minimum`, everywhere else uses `min`), no `code`/`off`/`source`, no normalization (lowercase codes missed), missed all 10 product coupons entirely, and `Number(record.f1)` could be `NaN` (→ ৳NaN in totals). It is imported by `suite.js` (currently unused there) and is the canonical lookup — fixed in place. | `suite-data.js:177-185` (was) |
| F-b | Minor (fixed) | **`write()` threw on storage failure.** Bare `localStorage.setItem` — private-mode / full storage threw inside cart/checkout click & submit handlers. | `suite-data.js:160-162` (was) |
| F-c | Minor (fixed) | **`cash()` rendered "৳NaN".** Non-finite values (e.g. from a bad discount) were formatted verbatim instead of degrading to ৳0. | `suite-data.js:79` (was) |
| d1 | Design | Empty-cart primary button is red (`.solid` → `var(--red)`); theme says black pill buttons. The secondary "Explore items" is the black one — inverted hierarchy. | `suite.css:1434-1435` |
| d2 | Design | Tracking timeline has no visual current/done styling beyond `<strong>` — no dots, no completed-step state. | `suite.css:849-854` |
| d3 | Design | Cart summary "Security & Privacy" block repeats itself ("Safe payments · Secure personal details" + "Safe Payments — your demo order stores nothing real."). | `suite.js:765` |

**Verified OK (not issues):** normal-case totals math is the same formula in all three places (preview / live refresh / stored order); coins deduction can't overdraw (`coinsUsed × 10 ≤ balance`); `checkoutStockIssue` correctly aggregates across variants and enforces stock + maxPerShopper; coupon form validates unknown / duplicate / 3-stack / minimum; save-for-later persists and restores; Confirm delivery awards +5 coins once; dispute and return submits dedupe per order; cart load filters invalid keys (`validCartKey`); all 46 product categories map to a store (no wrong-store grouping); per-store grouping + per-store subtotals render; More-to-love renders under cart (12 cards) and under empty cart; checkout blocks empty carts and out-of-stock lines with a message; coins cap (half of post-coupon subtotal) is applied consistently.

## Fixed (my files only)

| # | Fix | File / lines (now) | Verification |
|---|---|---|---|
| F-a | `promoFor()` rewritten to the canonical shape `{code, percent, off, min, minimum, cap, source}` (keeps `minimum` as alias): NOOK10, all 10 product coupons, active seller discounts; normalizes + validates codes; non-finite seller percents return `null` instead of poisoning totals. | `suite-data.js:177-215` | node import test: `NOOK10` → `{percent:10, min:0, cap:500}`; `nook10` (lowercase) resolves; `NOTE500` → `{off:500, source:"Samsung Galaxy Note 20 Ultra 5G smartphone"}`; `BOGUS99`/`""` → `null`; seller discount with `f1:"abc"` → `null`; valid `SAVE15` → `{percent:15, min:200}` |
| F-b | `write()` wrapped in try/catch — storage failure no longer throws in cart/checkout handlers; state stays in memory for the page view. | `suite-data.js:160-168` | node test with throwing `localStorage.setItem`: no throw |
| F-c | `cash()` guards non-finite input → `৳0` instead of `৳NaN`. | `suite-data.js:79-82` | node test: `cash(NaN)` → `৳0`, `cash(1250)` → `৳1,250`, `cash(undefined)` → `৳0` |

`node --check public/market-assets/suite-data.js` passes after the edits. No other file was touched (no edit to `suite.js`, `seller.js`, `suite.css`, `commerce.html`, `market.js`, `storefront.js`).

## Remaining — exact fix proposals for the lead (shared files, NOT applied)

### P-C1 — Cap stacked discounts and coins at the subtotal; never store a negative total
- `suite.js:166-174` — old:
```js
function appliedDiscount(sub) {
  return appliedCoupons.reduce((total, code) => total + couponDiscountFor(code, sub), 0);
}
```
new:
```js
function appliedDiscount(sub) {
  return Math.min(sub, appliedCoupons.reduce((total, code) => total + couponDiscountFor(code, sub), 0));
}
```
- `suite.js:142-145` — old: `return Math.min(Math.floor((coinsData().balance || 0) / 100) * 10, Math.floor(sub * 0.5));` new: `if (sub <= 0) return 0;` before that line.
- `suite.js:1597` — old: `total: sub + checkoutShipFee(value.city, entries) - couponValue(sub) - coinsUsed,` new: `total: Math.max(0, sub + checkoutShipFee(value.city, entries) - couponValue(sub) - coinsUsed),` (same `Math.max(0, …)` wrap at `:796` preview total and `:1488` live total).

### P-C2 — Apply the ৳1,500 threshold at checkout; fix the bar when everything already ships free
- `suite.js:124-130` — old:
```js
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  return allFree ? 0 : std;
```
new:
```js
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  if (allFree || subtotal(entries) >= FREE_SHIP_THRESHOLD) return 0;
  return std;
```
(Standard branch only — express/economy keep their fees. `shipOptionsFor()` standard fee should show Free under the same rule; it currently takes only one `entry`, so pass the cart subtotal or compute it in `checkoutPage`.)
- `suite.js:757` — old: `<p>${remaining > 0 ? `Add ${cash(remaining)} more for free shipping` : "You’ve unlocked free shipping on this order"}</p>` — new: compute `const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);` above the bar and use `<p>${allFree ? "Your items ship free" : remaining > 0 ? `Add ${cash(remaining)} more for free shipping` : "You’ve unlocked free shipping on this order"}</p>`.

### P-C3 — Scope coupons to the lines they belong to
- `suite.js:166-174` — change the discount functions to take the cart lines and scope each code: product coupon → only if that product is in the cart, discount capped at that product's line total; store coupon (`STORE_COUPONS`) → only on that store's lines subtotal (still respecting its `min`); NOOK10 / seller discounts stay cart-wide. Concretely, replace:
```js
function couponDiscountFor(code, sub) {
  const c = allCoupons()[code];
  if (!c || sub < (c.min || 0)) return 0;
```
with a version that receives `entries` and, for a product coupon, finds the matching line (`entries.find(([key]) => cartItem(key)?.coupon?.code === code)`) and returns `Math.min(c.off, lineTotal)` (0 if absent); for a store coupon, computes that store's lines subtotal via `storeFor(cartItem(key)).id` and applies the percent to that subtotal only. Update `appliedDiscount(sub)` → `appliedDiscount(sub, entries)` and its call sites (`:796`, `:849`, `:1481`, `:1581`, `:1597`, `appliedCouponsHTML`).

### P-M1 — Clamp cart qty to maxPerShopper
- `suite.js:1449-1453` — old:
```js
  if (target.dataset.cartQty) {
    const id = target.dataset.cartQty;
    cart[id] = Math.max(1, Math.min(99, Math.trunc(Number(target.value)) || 1));
```
new:
```js
  if (target.dataset.cartQty) {
    const id = target.dataset.cartQty;
    const max = cartItem(id)?.maxPerShopper ?? 99;
    cart[id] = Math.max(1, Math.min(max, Math.trunc(Number(target.value)) || 1));
```
(Also clamp on load at `:57-61` so a stored qty above a product's max is reduced instead of only rejected later at checkout.)

### P-M2 — Charge bundle / campaign prices
- `suite.js:6-35` imports — add `bundleFor, bundleUnitPrice` to the `suite-data.js` import list.
- `suite.js:773-774` — old: `const subtotal = (entries) => entries.reduce((total, [id, qty]) => total + cartItem(id).price * qty, 0);` new:
```js
const subtotal = (entries) =>
  entries.reduce((total, [id, qty]) => {
    const item = cartItem(id), bundle = bundleFor(item);
    const unit = bundle && qty >= bundle.qty ? bundleUnitPrice(item, bundle) : item.price;
    return total + unit * qty;
  }, 0);
```
Campaign price: in the same `subtotal`, prefer the SuperDeals nominated price for the item when one exists (`sellerPromotions().campaigns` → `nom.price` for the item id) — needs `sellerPromotions` imported too. Catalog `item.bundle {qty, unit}` should be honoured the same way when no seller bundle exists.

### P-M3 — Keep recipient/address/phone on the order; add a phone field
- `suite.js:853` — after `${field("Delivery address", "address", 'required maxlength="160" autocomplete="off"')}` insert `${field("Phone", "phone", 'required maxlength="20" autocomplete="off"')}`.
- `suite.js:1588-1599` — old:
```js
    const order = {
      id: recordId("NK"),
      items: entries,
      createdAt: new Date().toISOString(),
      city: value.city,
```
new: add `recipient: value.recipient, address: value.address, phone: value.phone,` after the `city: value.city,` line. Render recipient + address on the order card (`:885` muted line).

### P-M4 — Tracking must handle terminal / non-fulfillment statuses
- `suite.js:1408-1422` — old: `const current = Math.max(0, steps.indexOf(read("seller-order-status", {})[value]));` new:
```js
      const statusNow = read("seller-order-status", {})[value] ?? "Order placed";
      const current = steps.includes(statusNow) ? steps.indexOf(statusNow) : statusNow === "Completed" ? 3 : -1;
```
and in the modal, when `current === -1` show `<p>Order status: ${esc(statusNow)}</p>` instead of the timeline (covers Cancelled / Refund requested / Returned / Awaiting payment).
- `suite.js:882` — old: `const isDelivered = status === "Delivered";` new: `const isDelivered = status === "Delivered" || status === "Completed";`

### P-M5 — One status vocabulary
- `suite.js:882` — old: `const status = read("seller-order-status", {})[o.id] ?? "Order placed";` new: `const status = read("seller-order-status", {})[o.id] ?? "Unfulfilled";` (matches `seller.js:134`).

### P-M6 — Make buyer disputes actionable for the seller
- `seller.js:1151-1153` — old:
```js
    const d = read("seller-disputes", []).find((x) => x.id === value);
    if (!d) return false;
```
new: fall back to a normalized buyer dispute before returning false:
```js
    const d = read("seller-disputes", []).find((x) => x.id === value)
      ?? read("disputes", []).find((x) => "DSP-B-" + x.order === value)
        && { id: "DSP-B-" + read("disputes", []).find((x) => "DSP-B-" + x.order === value).order, orderId: read("disputes", []).find((x) => "DSP-B-" + x.order === value).order, buyer: "Buyer", reason: read("disputes", []).find((x) => "DSP-B-" + x.order === value).reason, status: "Opened", messages: [{ from: "buyer", text: read("disputes", []).find((x) => "DSP-B-" + x.order === value).details || read("disputes", []).find((x) => "DSP-B-" + x.order === value).reason, at: read("disputes", []).find((x) => "DSP-B-" + x.order === value).at }] };
    if (!d) return false;
```
(Cleaner: build the normalized object once in `returnsPage` and reuse it; replies/refunds/escalation must also write back to `nook-market-disputes` when the id starts with `DSP-B-`, not only to `seller-disputes`.)
- `seller.js:661-662` — old: `allDisputes.filter((d) => d.status === "Open").length` new: `allDisputes.filter((d) => d.status === "Open" || d.status === "Opened").length`. (Same "Opened" vs "Open" mismatch in the disputes table badge at `:662`.)

### P-M7 — Don't drop the seller-set refund for buyer returns
- `seller.js:1493` — old: `local[li] = { ...local[li], status: data.status, note: data.note?.trim() || local[li].note };` new: `local[li] = { ...local[li], status: data.status, refund: Number(data.refund) || local[li].refund, note: data.note?.trim() || local[li].note };`

### P-M8 — Don't reload checkout when applying a clipped coupon there
- `suite.js:1250-1256` — old: `appliedCoupons = [...appliedCoupons, value]; write("applied-coupons", appliedCoupons); coupon = appliedCoupons[0]; location.href = url("checkout");` new: `appliedCoupons = [...appliedCoupons, value]; write("applied-coupons", appliedCoupons); coupon = appliedCoupons[0]; if (view === "checkout") { refreshCheckoutTotal(); notify(value + " applied"); } else location.href = url("checkout");`

### P-M9 — Order confirmation
- `suite.js:1608` — old: `location.href = url("orders");` new: `write("last-order", order.id); location.href = url("orders", { placed: order.id });` and in `orderPage()` (`:856-895`) render a confirmation banner when `p.get("placed")` matches an order ("Order NK-… placed · Cash on delivery (demo) · arrives …"), with the order card highlighted. (Needs a small `orderPage` addition; no new route.)

### P-M10 — Remove the false "Extra 1% off with coins" claim (or implement it)
- `suite.js:222` — old: `${entry.choice ? `<p class="coins-note">Extra 1% off with coins</p>` : ""}` new: `` (delete the fragment). Same deletion in `market.js:434` and `storefront.js:424` (other slices' files). Alternative if the lead wants it real: add a Choice bonus inside `coinsDiscount()` (`suite.js:142-145`) — but that changes the "100 coins = ৳10, max half subtotal" rule, so removal is the honest minimal fix.

### P-M11 — One delivery ETA
- `suite.js:776-779` — old: `(city === "Dhaka" ? t("Estimated 2–4 days", "আনুমানিক ২–৪ দিন") : t("Estimated 3–6 days", "আনুমানিক ৩–৬ দিন"))` new: `(city === "Dhaka" ? t("Estimated 3–5 days", "আনুমানিক ৩–৫ দিন") : t("Estimated 5–7 days", "আনুমানিক ৫–৭ দিন"))` to match `deliveryRange()` / `shipOptionsFor()`.

### P-M12 — Refresh ship-option labels on city change
- `suite.js:1462` — old: `if (target.id === "checkout-city") refreshCheckoutTotal();` new: re-render the ship-options fieldset from `shipOptionsFor($("checkout-city").value, entries.length === 1 ? cartItem(entries[0][0]) : null)` inside `refreshCheckoutTotal()` (or re-run the fieldset HTML before the total update), preserving the checked `shipOption`. The label text must come from the same `shipOptionsFor()` call as the fee math.

### P-M13 — Don't total unavailable lines; warn in the cart
- `suite.js:741-742` — compute `const unavailable = entries.filter(([key]) => !available(cartItem(key)));` and base the cart `total` / free-ship bar on available lines only; render a warning ("Some items are unavailable and aren't included in the total — remove them to check out") above the groups when `unavailable.length`. Keep `checkoutStockIssue()` as the backstop.

### P-M14 — Honest Move-to-cart
- `suite.js:1279-1294` — old:
```js
    if (x && available(x)) {
      cart[value] = Math.min(x.maxPerShopper ?? 99, 1);
      write("cart", cart);
      paintHeader();
    }
    paint();
    notify("Moved back to cart");
```
new:
```js
    if (x && available(x)) {
      cart[value] = Math.min(x.maxPerShopper ?? 99, 1);
      write("cart", cart);
      paintHeader();
      paint();
      notify("Moved back to cart");
    } else {
      paint();
      notify("That item is unavailable right now");
    }
```
(Separately: store the saved qty alongside the key in `save-later` so the original qty is restored instead of always 1.)

### P-M15 — Subtotal row in the checkout summary
- `suite.js:853` — old: `<h2>${local("Order summary")}</h2>${entries.map(...).join("")}<p><span>${local("Delivery")}</span>` new: `<h2>${local("Order summary")}</h2>${entries.map(...).join("")}<p><span>${local("Subtotal")}</span>${money(sub)}</p><p><span>${local("Delivery")}</span>` (insert the Subtotal `<p>` immediately before the Delivery row).

### P-M16 — Validate applied coupons on load and on apply
- `suite.js:84-87` — old: `let appliedCoupons = read("applied-coupons", []).filter((c) => typeof c === "string");` new: `let appliedCoupons = read("applied-coupons", []).filter((c, i, a) => typeof c === "string" && a.indexOf(c) === i && Boolean(allCoupons()[c]));` (`allCoupons` is a hoisted function declaration, so this is safe at load time.)
- `suite.js:1250-1252` — in `apply-coupon`, before the duplicate check add: `if (!allCoupons()[value]) { notify("That coupon is no longer available"); return; }`

### P-M17 — Returns: per-item, with a note, gated by delivery
- `suite.js:1197-1202` — extend the return modal with an item picker (one checkbox per `order.items` line), a note textarea (`name="note"`, maxlength 300) and keep the reason select; submit (`:1562-1567`) must store `{order, items, reason, note, at: todayStr()}` and allow a second return for different items (check duplicates per order+item, not per order). Gate the "Request a return" button (`:885-895`) to delivered/completed orders only.

### P-M18 — Show the order date and a price breakdown
- `suite.js:885` — old: `<p class="muted">${esc(o.city)} · ${esc(o.payment)}` new: `<p class="muted">${o.createdAt ? esc(new Date(o.createdAt).toLocaleDateString("en-GB")) + " · " : ""}${esc(o.city)} · ${esc(o.payment)}` and add Subtotal / Delivery / Discount / Coins rows above the order total (the order record already stores `coupon` and `coinsUsed`; shipping fee and subtotal need deriving from `o.items` at render, or storing them at order creation — prefer storing `subtotal` + `shipping` in the order literal at `:1588-1599`).
- `suite.js:890` — "Review purchased items" should link per item (a review link under each `o.items` line) instead of only `o.items[0]`.

### Minor / design proposals (same files, quick wins)
- m2 — `suite.js:921`: drop `.slice(0, 12)` (or paginate); show the cap: `· cap ${cash(c.cap)}` when `c.cap` is finite.
- m3 — `suite.js:766`: swap the empty-cart CTAs so "Explore items" is the `.solid` (black) primary and "Sign in" the `.quiet` one.
- m4 — `suite.js:885`: `badge(status, "red")` → status-toned style (e.g. no `"red"` for Delivered/Completed; keep red only for Cancelled / Refund requested).
- m5 — `suite.js:873-880`: render `d.details` under the dispute reason in the returns tab.
- m6 — `suite.js:1562-1567`: store `at: todayStr()` on the return record and render it.
- m7 — `suite.js:822-833`: if `p.get("variant")` doesn't match a real variant, show the stock-issue empty state instead of silently checking out the default variant.
- m9 — `suite.js:70-72`: delete the dead `coupon` variable and its assignments (keep `couponValue()`).
- d1 — `suite.css:1434-1435`: `.empty-cart .solid { background: #191919; }` (black primary per theme; red stays for sale prices only).
- d2 — `suite.css:849-854`: give `.timeline li` a dot/marker and a completed state for steps before the current one.
- d3 — `suite.js:765`: dedupe the summary trust block to one "Safe payments" line.

## Verification

- Routes (curl, after my edits): `/` 200, `/commerce.html?view=cart` 200, `?view=checkout` 200, `?view=orders` 200, `?view=orders&tab=returns` 200, `?view=account&tab=coupons` 200, `?view=account&tab=coins` 200, `/market-assets/suite-data.js` 200, `/market-assets/suite.js` 200, `/market-assets/suite.css` 200.
- `node --check public/market-assets/suite-data.js` — pass. `node --check public/market-assets/suite.js` — pass (read-only check, not edited).
- Node import test of edited `suite-data.js` (localStorage stub): promoFor / cash / write all behave as in the Fixed table above; `cartKey`/`validCartKey` spot-checked (`f9204` + "EU 39" round-trips).
- Negative-total simulation (code's own formulas): sub ৳700, 3 flat coupons ৳1,300 → total −৳540 / −৳240 (coins on). This is C1, not a test artifact.
- **Other-slice re-verification:** `scan/nook/` was empty when I started — no other worker's notes existed to re-verify read-only. (If another slice lands notes, I can re-check then.)
- **Not verified live in a browser:** I am a subagent with no live browser — flows were traced by code reading + formula simulation, not clicked through. The lead should click through C1 (stack 3 product coupons on a small cart), C2 (৳1,500+ cart → checkout shipping), M1 (max-1 item qty), and M8 (clipped coupon on checkout) in the browser before closing those items.

## Counts

- **Found: 42** (3 critical, 19 major incl. fixed F-a, 17 minor incl. fixed F-b/F-c, 3 design).
- **Fixed by me: 3** (F-a, F-b, F-c — all in `suite-data.js`, the only file I own with live cart/order code).
- **Remaining: 39** — all in files outside my exclusive ownership (`suite.js`, `seller.js`, `suite.css`, `market.js`, `storefront.js`, `commerce.html`), delivered above as exact proposals with file/line/old/new. Nothing remaining is blocked on missing information; the two cross-slice items (M6/M7 seller-dispute + refund, M10 "1% off" claim in `market.js`/`storefront.js`) need the owning slices/lead to apply the seller-side half.
