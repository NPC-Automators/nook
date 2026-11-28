# Worker 7 — Deals + Choice + Bundles (Nook deep scan)

- **Slice:** Deals + Choice + bundles. Read-only: `market.js` is owned by worker 3,
  `suite.js` by worker 5 — **no code file was edited**. All fixes below are
  exact proposals (file / line / old / new) for the lead to apply.
- **Date scanned:** 2026-11-28. Server left live (`curl http://localhost:3000/` → 200);
  `/?department=deals`, `/commerce.html?view=search`, `?view=product&id=s75`,
  `?view=account&tab=coupons` all return 200 (static shells — page content is
  JS-rendered, so curl proves serving, not rendering).
- **Method:** full read of `market.js` (666 lines), `suite.js` deal/coupon/Choice/
  bundle/cart/checkout sections, `suite-data.js` badges/bundle helpers,
  `catalog.js` normalisation, `discovery.js` filters, `index.html`,
  `market.css` deal/Choice sections; plus Node verification scripts run
  against the real catalogue import (195 products).

## Data snapshot (verified by script, not by eye)

| Fact | Value |
|---|---|
| Catalogue products | 195 (`catalog.js`: 91 base + 104 extra) |
| Max discount in catalogue | **40%** — 0 products ≥ 50% |
| Deals (`discount ≥ 25%`, SuperDeals page set) | 116 products, 44 categories |
| Choice products | 60 — **all 60 have `freeShipping: true`** |
| Bundle products (`entry.bundle`) | 30 (7 base with `{qty, unit}` direct, 23 extra with `{qty, percent}` → unit computed) |
| Catalogue coupon codes | 11 unique (10 flat single-product codes + shared `XTRA10` on 15 products) + `NOOK10` + 3 store codes (`URBAN5`/`FORMA8`/`COMMON5`) |
| Discount-% arithmetic | **0 mismatches** across all 195 products (`round((original−price)/original×100) === discount`) |
| Extra-bundle unit math | all 23 correct; 7 base bundles store `unit` directly (`percent` undefined — any percent-based recompute yields `NaN`) |
| Urgency candidates (`discount ≥ 25` + stock 1–5) | **1 product only: `x1015` (stock 4)**; 7 products have stock ≤ 5 overall |
| Sold-out deal on the page | `n22` (25% off, stock 0) appears in "Today's deals" carousel |

## Verdicts that PASSED (do not "fix")

- **No countdown timer exists anywhere** — grep over `market.js`, `suite.js`,
  `suite-data.js`, `catalog.js`, `discovery.js`, `index.html`, `commerce.html`:
  no `countdown` / `setInterval` at all; the only `setTimeout`s are the toast
  hide and a blob-URL revoke. Correct per live AliExpress (which also has no
  countdown here); the static `Sale Ends: Dec 4, 10:59 (GMT+6)` line is the
  only sale-end wording, matching live. **Do not add a countdown.**
- Discount-% badges, `Save ৳X` lines and `-xx%` labels are arithmetically
  correct (see snapshot).
- Choice free-shipping promise holds **in data** (60/60 Choice items
  `freeShipping: true`); the holes are Express/Economy checkout branches (M6).
- SuperDeals header is black `#191919` (`market.css:1170`); theme tokens
  verified: `--red #f00633`, `--ax-yellow #fbea9c`, `--ax-super #fd384f`,
  `--ax-cream #fff6dd` (`market.css:10–23`); product cards borderless
  (`market.css:581–583`); coupon Copy buttons work via the delegated
  `[data-copy]` handler (`market.js:636–638`).

## Found issues

Severity: **critical** = false price / charged differently from promised;
**major** = label/promise wrong or inconsistent across views, or a feature
that does not work; **minor** = UX/wording/threshold inconsistency;
**design** = static/placeholder content or theme drift.

| # | Issue | Severity | File / line |
|---|---|---|---|
| C1 | "Up to 90% off" is FALSE — max catalogue discount is 40%, zero products ≥ 50%. Shown in 3 places | critical | `market.js:305`; `suite.js:301`, `suite.js:602` |
| C2 | Shared code `XTRA10` (15 products) collapses to ONE flat value: checkout gives flat **৳560 off** any order ≥ ৳1000, not 10%; hero tile shows "৳560 OFF" (x1033's 10%). On a ৳71,030 order the buyer loses ৳6,543 vs promised 10%; on a ৳1,030 order they gain ৳457 extra | critical | `suite.js:160–173`; `market.js:65–74`, `market.js:219–227` |
| C3 | Bundle pricing is display-only — never charged. `bundleUnitPrice` is used ONLY to render tag text; `subtotal`, cart lines, checkout summary and order total all use retail `price × qty`. Buying 3 of a "3 for ৳X each" bundle charges 3 × retail | critical | `suite.js:760`, `suite.js:773–774`, `suite.js:853`, `suite.js:1597`; `suite-data.js:131–146` |
| C4 | "Extra 1% off with coins" is false on every Choice card: coins pay **৳10 per 100 coins** (`coinsDiscount`), not 1%; a new user has 0 coins (100 coins takes ~4 days of visits/check-ins); and coins apply to the whole order, not to Choice items | critical | `market.js:434`; `suite.js:222`; `storefront.js:424`; mechanism `suite.js:142–145` |
| M1 | "Top selling" means two different things: homepage grid = top 10 overall by sold; suite search/department `richCard` = top 3 **per category** = **138/195 products (71%)** labelled "Top selling". 128 products get the label in search but not on the homepage | major | `market.js:49–55`; `suite.js:199–205` |
| M2 | "Best price" means two different things: homepage = cheapest per **category** (46 products); suite = cheapest per **sub** (53 products). 25 market-Best are not suite-Best, 32 suite-Best are not market-Best | major | `market.js:56–63`; `suite.js:207–210` |
| M3 | SuperDeals badge never appears on the SuperDeals page: `superDealBadge` only fires for seller-campaign nominations (`isSuperDeal`); the 116 catalogue deals (discount ≥ 25%) get no SuperDeals badge in grid, strip cards, rich cards or PDP | major | `suite-data.js:137–140` (used `market.js:426`, `suite.js:222`, `suite.js:760`) |
| M4 | "Today's deals" strip cards show NO discount badge, NO Choice badge, NO SuperDeals badge, NO save line, NO urgency, NO availability — and include sold-out `n22` (stock 0) as a normal-looking card linking to a PDP that says "Currently unavailable" | major | `market.js:241–252` (`stripCard`), `market.js:301` |
| M5 | Cart free-shipping bar promises "Free shipping on orders over ৳1500", but `checkoutShipFee` only frees standard shipping when **ALL** items are `freeShipping`. A ৳1500+ order of non-freeShip items still pays ৳60/৳120 at checkout | major | `suite.js:746–748` vs `suite.js:125–130` |
| M6 | Choice promise "ships free, no minimum order" is broken by Express/Economy: `shipOptionsFor` charges Express `std+90` and Economy ৳40/৳80 even for `freeShipping` items, and `checkoutShipFee` does the same. A Choice item + Express in Dhaka costs ৳150 shipping despite the promise | major | `suite.js:116–123`, `suite.js:125–130` |
| M7 | PDP coupon line reads "…off orders over **৳0**" for all 10 flat codes — their raw data has `min: undefined` (`normalizeExtra` keeps it). Same pattern would print "over ৳0" anywhere `min ?? 0` is rendered | major | `suite.js:186`; data `catalog.js:28–39`, `data/extra-products.js` flat coupons |
| M8 | Card line "New shoppers save ৳X with CODE" is unverified ("New shoppers" is never checked — anyone can use the code) and hides the minimum: `XTRA10` needs a ৳1000 subtotal, so the promised saving may not apply to that item alone. Also shows a flat ৳ amount for percent codes (see C2) | major | `market.js:433`; `storefront.js:424` (same line) |
| M9 | Bulk mode: grid shows `bulkUnitPrice` per unit but the save line still uses the retail save (`original − price`), so the "Save ৳X" next to a per-unit bulk price is wrong | major | `market.js:430–433` |
| M10 | Coupons are undiscoverable: hero tiles show only 6 of 12 codes (`slice(0,6)` — `SLEEP100`, `SHINE150`, `KETTLE200`, `STREAM300`, `GAME300`, `GIFT200` hidden); coupons wallet shows only the first 12 of 15 `allCoupons()` entries, so the 3 store codes `URBAN5`/`FORMA8`/`COMMON5` are never listed (only findable via PDP clip) | major | `market.js:74`; `suite.js:921` |
| M11 | Homepage Choice filter is session-only state (`choiceOnly`, module-local): not in the URL, lost on refresh / back / share — while the search page has a URL-based `?choice=1` facet for the same thing | major | `market.js:75`, `market.js:350`, `market.js:364`, `market.js:377`, `market.js:625–628`; `discovery.js:199–242` |
| m1 | Deal pills sit BELOW the "Today's deals" carousel they filter (user must scroll back up), and the "all" pill is labelled "Recommended" — colliding with the "Recommended" grid heading directly below the pills | minor | `market.js:284–294`, `market.js:311–314` |
| m2 | Duplicate "Recommended" headings on the deals page: deals-view `<h3>Recommended</h3>` immediately above a catalogue titled "Recommended" | minor | `market.js:314`; `market.js:388` |
| m3 | Sale-end date has no year and no expiry: "Dec 4, 10:59 (GMT+6)" hardcoded in 3 places; after 2026-12-04 the banners keep advertising a dead sale (today is 2026-11-28, 6 days left) | minor | `market.js:306`; `suite.js:301`, `suite.js:602` |
| m4 | Copy fallback shows the CODE as the button text (`button.textContent = code`) when clipboard fails — the button then reads e.g. "NOOK10" instead of "Copied"/"Copy failed", with no error feedback | minor | `market.js:79–96` (`copyCode`) |
| m5 | Two different "on sale" definitions: facet "On sale" = `discount > 0` (187 products) vs "Today's deals" department = `discount ≥ 25` (116 products) | minor | `discovery.js:328` vs `discovery.js:316–317`, `market.js:301` |
| m6 | Urgency threshold mismatch: grid "Only X left" requires `discount ≥ 25 AND stock ≤ 5` (only `x1015` qualifies catalogue-wide) while PDP shows it for ANY `stock ≤ 5` (7 products) | minor | `market.js:424–425` vs `suite.js:421`, `suite.js:462` |
| m7 | "Nook Choice" filter button label is hardcoded English, not `local()` like every other filter label | minor | `market.js:170` |
| m8 | Choice strip visibility is page-scoped: `hasChoice` checks only the current page rows (`matches`), so the strip vanishes on a page with no Choice item even when the result set contains Choice items | minor | `market.js:409–411` |
| D1 | "Today's deals" is a static set — the same 116 products every day, no daily rotation or date logic behind the "Today's" claim | design | `market.js:301`, `market.js:311` |
| D2 | Strip cards carry a `1px solid` border, drifting from the borderless-white-card theme (product cards are `border: 0`) | design | `market.css` `.strip-card` (~line 1155) |
| D3 | `aria-labelledby="deals-view-title"` on `#deals-view` dangles while the view is hidden — the `h2#deals-view-title` only exists after `renderDealsView()` renders it | design | `index.html:59`; `market.js:305` |
| D4 | NOOK10 cap (৳500) is hardcoded as tile text in `market.js` while the real cap lives in `suite.js:159` — the two will drift if either changes | design | `market.js:66`, `market.js:223`; `suite.js:159` |

## Exact-fix table (for the lead to apply; worker 3 owns `market.js`, worker 5 owns `suite.js`)

### C1 — "Up to 90% off" → "Up to 40% off" (also adds the missing year, m3)

`market.js:305` — old: `<h2 id="deals-view-title">SuperDeals <span>— Black Friday — Up to 90% off</span></h2>`
— new: `<h2 id="deals-view-title">SuperDeals <span>— Black Friday — Up to 40% off</span></h2>`

`market.js:306` — old: `<p>Sale Ends: Dec 4, 10:59 (GMT+6)</p>`
— new: `<p>Sale Ends: Dec 4, 2026, 10:59 (GMT+6)</p>`

`suite.js:301` (categories page banner) — old: `<span>Up to 90% off — deals end Dec 4, 10:59 (GMT+6)</span>`
— new: `<span>Up to 40% off — deals end Dec 4, 2026, 10:59 (GMT+6)</span>`

`suite.js:602` (department page banner) — old: same span as above
— new: same replacement as above.

### C2 — XTRA10: make percent codes percent-based at checkout and on tiles

`suite.js:160` — old: `for (const x of products) if (x.coupon) map[x.coupon.code] = { ...x.coupon, source: x.name };`
— new: `for (const x of products) if (x.coupon) map[x.coupon.code] = { ...x.coupon, off: x.coupon.percent ? 0 : x.coupon.off, source: x.name };`
(Why: `couponDiscountFor` takes the `c.off` branch first, so a shared percent code
must carry `off: 0` to reach the percent branch. Only `XTRA10` is a shared
percent code; the 10 flat codes have no `percent` and are unaffected.)

`market.js:65–74` — old: `  ].sort((a, b) => (b.off || 0) - (a.off || 0)),\n].slice(0, 6);`
— new: `  ].sort((a, b) => (b.off || 0) - (a.off || 0)).map((coupon) => (coupon.percent ? { ...coupon, off: 0 } : coupon)),\n].slice(0, 6);`
(Then the tile's existing `coupon.off ? … : coupon.percent + "% OFF"` renders
"10% OFF" instead of the arbitrary "৳560 OFF" from the last `XTRA10` product.)

### C3 — Charge the bundle price (pricing path, not just the tag)

Add an effective-unit-price helper in `suite-data.js` (after `bundleUnitPrice`,
~line 135) — new function:
`export function effectiveUnitPrice(entry, qty) { return entry.bundle && qty >= entry.bundle.qty ? entry.bundle.unit : entry.price; }`
(Uses `bundle.unit` directly — the 7 base bundles have no `percent`, so a
percent recompute would be `NaN`. The `qty >= bundle.qty` gate matches the
"buy N for ৳X each" wording.)

`suite.js:773–774` — old: `const subtotal = (entries) =>\n  entries.reduce((total, [id, qty]) => total + cartItem(id).price * qty, 0);`
— new: `const subtotal = (entries) =>\n  entries.reduce((total, [id, qty]) => total + effectiveUnitPrice(cartItem(id), qty) * qty, 0);`
(`effectiveUnitPrice` must be added to the `suite-data.js` import at
`suite.js:35–36`. This one change flows through the checkout preview total
`suite.js:796`, the order total `suite.js:1597`, and coupon/coins bases.)

`suite.js:760` (cart line) — old: `${money(x.price * qty)}</article>`
— new: `${money(effectiveUnitPrice(x, qty) * qty)}</article>`

`suite.js:853` (checkout order summary) — old: `${money(cartItem(id).price * n)}</p>`
— new: `${money(effectiveUnitPrice(cartItem(id), n) * n)}</p>`

Follow-on inside C3 (same issue, PDP buy box): the PDP buy box
(`suite.js:462` `buyContent`) shows only the retail price and never mentions
the bundle — add a bundle line there once the pricing path above lands
(exact text left to worker 5; the line should read
`Bundle deal: buy ${entry.bundle.qty} for ${cash(entry.bundle.unit)} each`
and the quantity input should default to `bundle.qty` when the buyer comes
from a bundle context). Do not present the bundle as a saving anywhere until
the charge path above is live.

### C4 — "Extra 1% off with coins" → honest coins wording (3 sites)

`market.js:434` — old: `${item.choice ? `<p class="coins-note">Extra 1% off with coins</p>` : ""}`
— new: `${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}`

`suite.js:222` (inside `richCard`) — old: `${entry.choice ? `<p class="coins-note">Extra 1% off with coins</p>` : ""}`
— new: `${entry.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}`

`storefront.js:424` — old: `${item.choice ? `<p class="coins-note">Extra 1% off with coins</p>` : ""}`
— new: `${item.choice ? `<p class="coins-note">Pay with coins at checkout</p>` : ""}`
(100 coins = ৳10 off, capped at half the subtotal — the existing
`coinsDiscount` mechanism is fine; only the "1%" claim is false.)

### M1 — Unify "Top selling" on the homepage definition (top 10 overall)

`suite.js:203–205` — old:
```
function isTopSelling(entry) {
  return topSellersIn(entry.category).slice(0, 3).some((x) => x.id === entry.id);
}
```
— new:
```
function isTopSelling(entry) {
  return [...products].sort((a, b) => salesFor(b) - salesFor(a)).slice(0, 10).some((x) => x.id === entry.id);
}
```
(Matches `market.js:49–55`. Cache the sorted top-10 once at module scope if
preferred — behaviour must be the same set. `topSellersIn` then becomes unused
by this function; it is still used by "Customers also viewed", so keep it.)

### M2 — Unify "Best price" on the homepage definition (cheapest per category)

`suite.js:207–210` — old:
```
function isBestPrice(entry) {
  if (!entry.sub) return false;
  const sibs = products.filter((x) => x.sub === entry.sub);
  return sibs.length > 1 && Math.min(...sibs.map((x) => x.price)) === entry.price;
}
```
— new:
```
function isBestPrice(entry) {
  const sibs = products.filter((x) => x.category === entry.category);
  return sibs.length > 1 && Math.min(...sibs.map((x) => x.price)) === entry.price;
}
```
(Matches `market.js:56–63` and its comment "cheapest product in its own
department". Note the homepage set includes seller listings; the suite set
should too — both read the same `products` import.)

### M3 — Badge SuperDeals-page products as SuperDeals

`suite-data.js:137–140` — old:
```
export function superDealBadge(entry) {
  return isSuperDeal(entry)
    ? `<span class="superdeals-badge">SuperDeals</span>`
    : "";
}
```
— new:
```
export function superDealBadge(entry) {
  return isSuperDeal(entry) || (entry.discount ?? 0) >= 25
    ? `<span class="superdeals-badge">SuperDeals</span>`
    : "";
}
```
(Seller-campaign nominations keep their badge; every catalogue deal
`discount ≥ 25` now also gets one, in grid / strip / rich cards / PDP / cart,
since all of those already render `superDealBadge(item)`.)

### M4 — Strip cards: hide sold-out deals, show deal info

`market.js:301` — old: `const deals = products.filter((item) => item.discount >= 25);`
— new: `const deals = products.filter((item) => item.discount >= 25 && stockFor(item) > 0);`
(`stockFor` is already imported in `market.js:11`. Removes `n22` from the
carousel; the Recommended grid already routes stock-0 items to
"Check availability" via `available()`.)

`market.js:241–252` (`stripCard`) — old:
```
function stripCard(item, action) {
  const save = item.original > item.price ? item.original - item.price : 0;
  return `<article class="strip-card">
    <a class="strip-photo" href="/commerce.html?view=product&id=${item.id}">${photo(item)}</a>
    <h3><a href="/commerce.html?view=product&id=${item.id}">${esc(item.name)}</a></h3>
    <p class="strip-price"><span class="money sale">${price(item.price)}</span>${save ? `<s>${price(item.original)}</s>` : ""}</p>
```
— new: add the badges + save + urgency inside the card (same data the grid
card already computes):
```
function stripCard(item, action) {
  const save = item.original > item.price ? item.original - item.price : 0;
  const stock = stockFor(item);
  return `<article class="strip-card">
    <a class="strip-photo" href="/commerce.html?view=product&id=${item.id}">${photo(item)}</a>
    <span class="card-badges">${item.discount ? `<span class="offer">−${item.discount}%</span>` : ""}${item.choice ? `<span class="choice-badge">Choice</span>` : ""}${superDealBadge(item)}</span>
    <h3><a href="/commerce.html?view=product&id=${item.id}">${esc(item.name)}</a></h3>
    <p class="strip-price"><span class="money sale">${price(item.price)}</span>${save ? `<s>${price(item.original)}</s>` : ""}</p>
    ${save ? `<p class="save-line">Save ${price(save)}</p>` : ""}
    ${stock > 0 && stock <= 5 ? `<p class="urgency-line">${visual("lightning")} Only ${stock} left</p>` : ""}
```
(rest of the function unchanged). Note: this also enriches the Recently-viewed
and Buy-again strips, which share `stripCard` — that is a deliberate
improvement, not a regression.

### M5 — Make the ৳1500 free-shipping bar true at checkout

`suite.js:125–130` — old:
```
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  return allFree ? 0 : std;
```
— new:
```
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  if (allFree) return 0;
  const sub = entries.reduce((total, [key, n]) => total + (cartItem(key)?.price ?? 0) * n, 0);
  return sub >= FREE_SHIP_THRESHOLD ? 0 : std;
```
(`FREE_SHIP_THRESHOLD` = 1500 is already defined at `suite.js:74`. This only
changes the standard option; Express/Economy are covered by M6.)

### M6 — Choice free shipping must cover Express/Economy (or qualify the promise)

`suite.js:116–123` (`shipOptionsFor`) — old:
`{ id: "express", name: "Express delivery", fee: std + 90, eta: "1–2 days", range: fmtDay(fast) + " - " + fmtDay(fastEnd) },`
— new:
`{ id: "express", name: "Express delivery", fee: entry && entry.freeShipping ? 90 : std + 90, eta: "1–2 days", range: fmtDay(fast) + " - " + fmtDay(fastEnd) },`
and old: `{ id: "economy", name: "Economy delivery", fee: city === "Dhaka" ? 40 : 80, eta: "6–9 days", range: fmtDay(slow) + " - " + fmtDay(slowEnd) },`
— new: `{ id: "economy", name: "Economy delivery", fee: entry && entry.freeShipping ? 0 : city === "Dhaka" ? 40 : 80, eta: "6–9 days", range: fmtDay(slow) + " - " + fmtDay(slowEnd) },`
(Express keeps its ৳90 uplift even for Choice items; Economy becomes free.)

`suite.js:125–130` (`checkoutShipFee`, same function as M5 — apply together) —
old:
```
  if (shipOption === "express") return std + 90;
  if (shipOption === "economy") return city === "Dhaka" ? 40 : 80;
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  return allFree ? 0 : std;
```
— new:
```
  const allFree = entries.length > 0 && entries.every(([key]) => cartItem(key)?.freeShipping);
  if (shipOption === "express") return allFree ? 90 : std + 90;
  if (shipOption === "economy") return allFree ? 0 : city === "Dhaka" ? 40 : 80;
  if (allFree) return 0;
  const sub = entries.reduce((total, [key, n]) => total + (cartItem(key)?.price ?? 0) * n, 0);
  return sub >= FREE_SHIP_THRESHOLD ? 0 : std;
```
(This single replacement covers both M5 and M6 for `checkoutShipFee`.)
Alternative if the lead prefers wording over behaviour: change the Choice
dialog (`index.html:190`) to "Standard delivery is free on all Choice items"
and leave the fees — but the bar/promise currently says "free shipping",
so the fee fix is the honest one.

### M7 — PDP coupon line must not print "over ৳0"

`suite.js:186` — old:
`lines.push(`<p class="pdp-coupon">Store coupon: <strong>${esc(entry.coupon.code)}</strong> — ${cash(entry.coupon.off)} off orders over ${cash(entry.coupon.min ?? 0)} ${clipBtn(entry.coupon.code)}</p>`);`
— new:
`lines.push(`<p class="pdp-coupon">Store coupon: <strong>${esc(entry.coupon.code)}</strong> — ${entry.coupon.percent ? entry.coupon.percent + "% off" : cash(entry.coupon.off) + " off"}${entry.coupon.min ? ` off orders over ${cash(entry.coupon.min)}` : " on any order"} ${clipBtn(entry.coupon.code)}</p>`);`
(The percent branch also stops the PDP advertising a flat ৳ amount for
`XTRA10` — consistent with the C2 fix.)

### M8 — "New shoppers save" → honest, threshold-aware wording (2 sites)

`market.js:433` — old: `${save ? `<p class="save-line">Save ${price(save)}${item.coupon ? ` · New shoppers save ${price(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}</p>` : ""}`
— new: `${save ? `<p class="save-line">Save ${price(save)}${item.coupon ? ` · Save ${item.coupon.percent ? item.coupon.percent + "%" : price(item.coupon.off)} with ${esc(item.coupon.code)}${item.coupon.min ? ` on orders over ${price(item.coupon.min)}` : ""}` : ""}</p>` : ""}`

`storefront.js:424` (same save line, `cash` instead of `price`) — old:
`${save ? `<p class="save-line">Save ${cash(save)}${item.coupon ? ` · New shoppers save ${cash(item.coupon.off)} with ${esc(item.coupon.code)}` : ""}</p>` : ""}`
— new:
`${save ? `<p class="save-line">Save ${cash(save)}${item.coupon ? ` · Save ${item.coupon.percent ? item.coupon.percent + "%" : cash(item.coupon.off)} with ${esc(item.coupon.code)}${item.coupon.min ? ` on orders over ${cash(item.coupon.min)}` : ""}` : ""}</p>` : ""}`

### M9 — Hide the retail save line in bulk mode

`market.js:433` — old: `${save ? `<p class="save-line">Save ${price(save)}${item.coupon ? …` : ""}`
— new: `${!state.bulk && save ? `<p class="save-line">Save ${price(save)}${item.coupon ? …` : ""}`
(i.e. prefix the existing save-line expression with `!state.bulk && `; the
bulk card already shows the per-unit bulk price and the "/ unit · MOQ 20"
label, so dropping the retail save line removes the false number. Combine
with the M8 replacement on the same line.)

### M10 — Show all coupon codes (hero tiles + wallet)

`market.js:74` — old: `].slice(0, 6);` — new: `];`
(The hero grid is 6 columns, so 12 codes render as 2 rows; the deals-view
coupon carousel already scrolls horizontally.)

`suite.js:921` — old: `const available = Object.values(allCoupons()).slice(0, 12);`
— new: `const available = Object.values(allCoupons());`
(This surfaces `URBAN5`/`FORMA8`/`COMMON5` in the wallet for the first time.)

### M11 — Put the Choice filter in the URL (3 files)

`discovery.js:215` (inside `searchState`, after the `deal:` line) — old:
`    deal: params.get("deals") === "1",`
— new:
`    deal: params.get("deals") === "1",\n    choice: params.get("choice") === "1",`

`discovery.js:237` (inside `urlState`, after the `deals:` line) — old:
`    deals: state.deal ? "1" : "",`
— new:
`    deals: state.deal ? "1" : "",\n    choice: state.choice ? "1" : "",`

`market.js:75` — old: `let choiceOnly = false;` — new: *(delete the line)*

`market.js:350` — old: `let source = choiceOnly ? products.filter((item) => item.choice) : products;`
— new: `let source = state.choice ? products.filter((item) => item.choice) : products;`

`market.js:364` — old: `state.rating || state.deal || state.stock || state.bulk || choiceOnly);`
— new: `state.rating || state.deal || state.stock || state.bulk || state.choice);`

`market.js:377` — old: `if (choiceFilter) choiceFilter.setAttribute("aria-pressed", String(choiceOnly));`
— new: `if (choiceFilter) choiceFilter.setAttribute("aria-pressed", String(state.choice));`

`market.js:625–628` — old:
```
get("choice-filter").addEventListener("click", () => {
  choiceOnly = !choiceOnly;
  state.page = 1;
  render();
});
```
— new:
```
get("choice-filter").addEventListener("click", () => {
  state = { ...state, choice: !state.choice, page: 1 };
  commitResults();
});
```
(`commitResults` pushes the URL, so back/refresh/share now preserve the
filter. `applyFilters` spreads `...state`, so the facet form preserves it.
The suite search page's `?choice=1` facet is a separate view and is
unaffected.)

### m1 — Pills above the carousel; "All deals" label

`market.js:287–290` (`dealPills`) — old: `key === "all"\n          ? "Recommended"`
— new: `key === "all"\n          ? "All deals"`

`market.js:311–313` — old:
```
    <h3 class="deals-subhead">Today's deals</h3>
    <div class="deals-carousel">${shown.map((item) => stripCard(item)).join("") || `<p class="empty">No deals in this category right now.</p>`}</div>
    <div class="deal-pills" role="group" aria-label="Deal categories">${dealPills()}</div>
```
— new:
```
    <div class="deal-pills" role="group" aria-label="Deal categories">${dealPills()}</div>
    <h3 class="deals-subhead">Today's deals</h3>
    <div class="deals-carousel">${shown.map((item) => stripCard(item)).join("") || `<p class="empty">No deals in this category right now.</p>`}</div>
```

### m2 — Drop the duplicate "Recommended" subhead

`market.js:314` — old: `    <h3 class="deals-subhead">Recommended</h3>`;`
— new: *(delete the line; the catalogue heading below already reads
"Recommended" for `department=deals`, `market.js:388`)*

### m3 — Covered by C1 (year added to all three "Dec 4" strings)

### m4 — Copy failure must not display the code as the button

`market.js:79–96` (`copyCode`) — old:
```
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done, () => {
      button.textContent = code;
      announce(`Code: ${code}`);
    });
  } else {
    button.textContent = code;
    announce(`Code: ${code}`);
  }
```
— new:
```
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(code).then(done, () => {
      button.textContent = "Copy failed";
      announce(`Could not copy ${code}`);
      setTimeout(() => { button.textContent = "Copy"; }, 2000);
    });
  } else {
    button.textContent = "Copy failed";
    announce(`Could not copy ${code}`);
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  }
```

### m5 — Align the "On sale" facet with the deals threshold

`discovery.js:328` — old: `(!state.deal || item.discount > 0) &&`
— new: `(!state.deal || item.discount >= 25) &&`
(Note: this changes the facet from 187 products to the same 116 as the deals
department. If the lead wants to keep a broader "any discount" filter, the
alternative is to relabel the facet "Any discount" — do one or the other,
not both wordings for different sets.)

### m6 — Align the urgency threshold (grid = PDP)

`market.js:424` — old: `const lowStock = item.discount >= 25 && stock > 0 && stock <= 5;`
— new: `const lowStock = stock > 0 && stock <= 5;`
(Now 7 products show "Only X left" on the grid, matching the PDP rule at
`suite.js:421`/`suite.js:462`. The flame icon + red text already match the
live-AliExpress "Only X left" pattern per GAPLIST.)

### m7 — Localise the Choice filter label

`market.js:170` — old: `<button class="filter filter-choice" type="button" id="choice-filter" aria-pressed="false">Nook Choice</button>`;`
— new: `<button class="filter filter-choice" type="button" id="choice-filter" aria-pressed="false">${local("Nook Choice")}</button>`;`

### m8 — Choice strip should reflect the result set, not just the page

`market.js:410` — old: `const hasChoice = matches.some((item) => item.choice);`
— new: `const hasChoice = source.some((item) => item.choice);`
(Caveat: `source` has the category/deal-department/Choice filters applied but
not the text-query/price filters that `findResults` applies, so the strip can
appear when a query excludes every Choice item. A fully exact version needs
the unpaginated result set from `findResults`; this one-line change is the
safe improvement — the strip opens an informational dialog, it does not
filter, so a false positive is harmless and a false negative (today's
behaviour) hides the Choice promise.)

### D1 — "Today's deals" → honest label (no daily rotation exists)

`market.js:311` — old: `<h3 class="deals-subhead">Today's deals</h3>`
— new: `<h3 class="deals-subhead">Top deals</h3>`
(True daily rotation is a remaining item, below — it needs a date-based
selection rule, not a rename.)

### D2 — Borderless strip cards

`market.css` `.strip-card` — old: `  border: 1px solid var(--line);`
— new: `  border: 0;`
(Only the `.strip-card` rule, ~line 1155 — product cards are already
`border: 0` at `market.css:583`.)

### D3 — Fix the dangling `aria-labelledby` on the deals view

`index.html:59` — old: `<section id="deals-view" class="deals-view" aria-labelledby="deals-view-title" hidden></section>`
— new: `<section id="deals-view" class="deals-view" aria-label="SuperDeals" hidden></section>`

### D4 — Derive the NOOK10 cap text from the cap value

`market.js:66` — old: `  { code: "NOOK10", off: 0, percent: 10, min: 0 },`
— new: `  { code: "NOOK10", off: 0, percent: 10, min: 0, cap: 500 },`

`market.js:223` (inside the coupon-tile template) — old:
`coupon.code === "NOOK10" ? "on any order · max ৳500 off" : "on any order"`
— new:
`` `on any order${coupon.cap ? ` · max ${price(coupon.cap)} off` : ""}` ``
(Requires the tile's `<small>` expression to keep the `coupon.min ? … : …`
structure — replace only the `NOOK10` branch with the template above.)

## Remaining items (no exact fix proposed — needs a lead/product decision)

| # | Item | Why it stays open |
|---|---|---|
| G1 | **Gift cards: no buyer flow, and two products are misfiled.** There is no gift-card product type, denomination picker, recipient/email delivery, or footer link. The only "Gift Cards" in the system are two ordinary products misfiled under `sub: "Gift Cards"` — `x1045` Train Whistle and `x1046` #4 Gold Jumbo Candle (`data/extra-products.js:1059,1084`) — inside the `gift` category that also has the `Gift Cards & Gifts` department (`taxonomy.js:160`). | Needs a product decision: build real gift cards (denominations + recipient delivery) or remove the department/sub label and re-file x1045/x1046. **Do not fake gift cards** — no placeholder flow was invented. |
| G2 | **Welcome Deal: no buyer-facing Welcome Deal exists.** The only traces are `NOOK10`'s source label `"Nook welcome offer"` (`suite.js:159`, visible only in the coupons wallet) and the seller-side `WELCOME10` first-store coupon (`seller.js:454,1467–1469`). AliExpress has a dedicated Welcome Deal surface for new users; Nook has none (no badge, section, or new-user flow). | Needs a design decision: what a Nook Welcome Deal is (eligibility, badge, placement) before any code is written. |
| G3 | **Bundle "3 from $2.99" carousel missing** (`FEATURE-MAP.md` F8, still marked missing). Catalogue data exists (30 bundle products) but there is no bundle-deal carousel on the deals page — bundles surface only as one text line in the PDP AI overview (`suite.js:422`) and (seller bundles only) as a cart tag. | Blocked on C3: a bundle carousel that advertises per-unit prices must not ship before the charge path actually charges them. Build the carousel after C3 lands. |
| G4 | **Sale auto-expiry + shared coupon constants.** "Dec 4" is hardcoded in 3 places with no `SALE_END` constant and no hide-after-end logic (m3 fixes the year only); the NOOK10 cap is still duplicated between `suite.js:159` and the `market.js` tile (D4 fixes the tile side only — the cap value itself still lives in two files). | Needs a lead decision on a shared constants home (e.g. export sale-end + `NOOK10` from `suite-data.js`) and on what the page shows after Dec 4, 2026. |

## Cross-checks / notes for the lead

- **Coupon stacking** (`suite.js:172–173`): each applied coupon is computed on
  the full subtotal and summed (additive, not compounding), max 3 codes.
  This is coherent and was not filed as an issue — but it amplifies C2: a
  wrong flat `XTRA10` stacks on top of other codes.
- **Seller bundles**: the default seed bundle `BND-1` ("Buy 2 get 10% off")
  ships with `products: []` (`seller.js:290`), so `bundleTag` never fires
  until a seller attaches products manually; the bundle form itself is
  validated (`qty` 2–10, `off` 1–50, `seller.js:1655–1662`). Catalogue
  bundles (`entry.bundle`) and seller bundles (`seller-promotions`) are two
  separate systems that never meet — the cart tag only reads seller bundles,
  the PDP line only reads catalogue bundles.
- **Choice dialog** (`index.html:184–194`): promise text is "Free shipping —
  on all Choice items… return within 7 days… refund to your original payment
  method", with a demo disclaimer. Data supports the shipping half (60/60);
  the 7-day return / refund wording is a demo promise with no live
  shipment or payment behind it — flagged here for awareness, not filed as
  a separate issue since the dialog itself carries the disclaimer.
- **"Make it a gift" hero campaign** (`market.js:33`) is a gift-*ideas*
  campaign linking to accessories — not a gift-card flow; no issue.
- **Re-verification of another slice:** not possible yet — `scan/nook/` was
  empty at scan time (no other worker notes filed). No other slice's fixes
  were re-verified.
- **Files touched by this worker:** only this notes file. No code file was
  edited, the server was never stopped/restarted, no git push was made.
