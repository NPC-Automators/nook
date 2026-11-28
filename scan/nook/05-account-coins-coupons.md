# Nook Deep Scan — Slice 05: Account + Coins + Coupons + Wishlist

- **Worker:** 5 of 10 · **Date:** 2026-11-28 (01:23–01:35 Dhaka)
- **Scope:** Account views (`?view=account`, tabs overview/saved/profile/messages/coupons/coins/followed/recent), coins wallet + daily check-in + checkout redemption, coupons wallet + stacking, followed stores, wishlist, messages inbox, profile/settings, order-history link, addresses. Exclusive edit rights: `public/market-assets/suite.js` only. No other file was edited by this worker. No git push. Server (`node server.mjs`, port 3000) never stopped, killed, or restarted.
- **Method:** full read of `suite.js` account/coins/coupons/checkout regions; `suite-data.js` (`read`/`write`/`url`/`normalizePromoCode`/`promoFor`); `storefront.js` header account menu (read-only); `seller.js` message threads (read-only); `catalog.js` + `data/extra-products.js` coupon inventory; Node harnesses replicating the exact coins/coupon formulas pre- and post-fix; `curl` of all 8 account tabs + orders + checkout (all 200); `npm run check` (all files pass).
- **Counts:** found **22** (6 major, 14 minor, 2 design) · fixed **22** · remaining **15** (4 major feature gaps + 11 minor/design deferred, R1–R15 below).

## Verified correct (no fix needed)

- Core coins math: 100 coins = ৳10 off, capped at half the subtotal; spend at checkout is exactly discount × 10 (harness: balance 250, sub ৳1000, NOOK10 → coupon ৳100, coins ৳20, spend 200, left 50, total ৳940; cap-binds case balance 10000, sub ৳100 → coins ৳50, spend 500).
- Check-in / daily-visit once-per-day guards existed at handler level; coins spend deducted exactly once at order submit; applied coupons cleared after order; `useCoins` reset after order.
- Coupon stacking cap of 3 enforced in both apply paths and the coupon form; min-subtotal enforced in the form; NOOK10 cap (max ৳500) enforced in the math.
- Follow/unfollow toggle + persistence works; empty states exist for all 8 tabs; order-history tile links to `?view=orders`; `read()` falls back safely on corrupt JSON.
- Stacking sums each coupon on the **full** subtotal (NOOK10 10% + URBAN5 5% on ৳1000 = ৳150, not sequential ৳145) — consistent at every total site; documented as the demo rule, not a bug (R13).

## Found issues

| # | Issue | Severity | File / line (post-fix) |
|---|---|---|---|
| C1 | "Extra 1% off with coins" on every Choice card (60 Choice products) had **zero** implementation in checkout math — a false claim on cards in `suite.js`, `market.js:449`, `storefront.js:424` | major | `suite.js:161` (`choiceBonus`), `:247` (card label) |
| C2 | `todayStr()` used the UTC date, so check-in / daily visit followed the UTC day, not the Dhaka day (00:00 UTC = 06:00 Dhaka): a second +20 check-in (+10 visit) was possible inside one Dhaka calendar day | major | `suite.js:171` |
| C3 | Wishlist +5 coins farmable: save → remove → save the same item awarded +5 every time (no per-item guard) | major | `suite.js:1423` |
| C4 | Coupons wallet `Object.values(allCoupons()).slice(0, 12)` cut off **all 3 store coupons** (URBAN5/FORMA8/COMMON5): 15 coupons exist (NOOK10 + 11 product + 3 store), only the first 12 shown, store coupons undiscoverable in the wallet | major | `suite.js:961` |
| C5 | Wishlist tab had no Remove or Add-to-cart action — the only way to remove an item was opening each PDP | major | `suite.js:295`, `:1004` |
| C6 | Messages inbox was send-only: seller replies (Seller Center `TH-DRAFT-*` threads) never surfaced to the buyer; drafts had no date and no delete | major | `suite.js:1027` |
| C7 | Followed-stores tab showed `stats.followers` while the PDP store card shows `followers + 1` when followed — same store, two different counts | minor | `suite.js:1047` |
| C8 | `appliedCoupons` loaded from localStorage with no validation — stale/unknown codes (e.g. a switched-off seller discount) occupied a stack slot and rendered "−৳0" | minor | `suite.js:86` |
| C9 | Applied-coupon line showed "−৳0" with no reason when the coupon's min subtotal wasn't met | minor | `suite.js:845` |
| C10 | Clip/apply paths accepted unknown codes; checkout clipped-chips rendered dead Apply buttons for them | minor | `suite.js:1311`, `:892` |
| C11 | Confirm-delivery +5 had no handler-level once-only guard (UI-only protection via button replacement) | minor | `suite.js` confirm-delivery handler |
| C12 | Coins "How to earn" omitted Confirm-delivery +5; no coin-value display; no indicator the +10 visit was awarded today | minor | `suite.js:978` |
| C13 | Wishlist and Recently-viewed empty states had no Browse CTA (Followed/Messages did) | minor | `suite.js:1004`, `:1012` |
| C14 | PDP save-button label swap hardcoded English, breaking the Bangla UI until repaint | minor | `suite.js` save handler |
| C15 | Overview tiles showed counts for Coins / Followed stores but not Wishlist / Coupons | minor | `suite.js:1053`, `:1056` |
| C16 | Followed-stores set loaded unfiltered (stale ids could make the tile count disagree with the cards); seller-registered stores never rendered in the tab | minor | `suite.js:89`, `:1047` |
| C17 | Profile was name + city only (G2 partial) — no email/phone | minor | `suite.js:1017` |
| C18 | "Use my coins" checkbox sat below the Total, easy to miss | minor | `suite.js:892` |
| C19 | NOOK10 cap (max ৳500 off) shown nowhere in the wallet | minor | `suite.js:958` |
| C20 | Deactivated seller coupons rendered in the clipped list as "0% off · min ৳0" via a fallback object | minor | `suite.js:961` |
| C21 | No coupon expiry model anywhere; nothing said so | design | `suite.js:961` |
| C22 | Followed tab used a lone "★ N" while the PDP uses stars + numeric rating + feedback % | design | `suite.js:1047` |

## Fixed (all in `public/market-assets/suite.js`)

| # | Fix | Location |
|---|---|---|
| C1 | Implemented the Choice bonus for real: new `choiceBonus(entries)` = 1% off Choice items, only when "Use my coins" is on **and** balance ≥ 100; it is a bonus, never deducted from the balance, so the 100 = ৳10 spend conversion stays exact. Wired identically into all four total sites — checkout render, `refreshCheckoutTotal`, `recordCheckoutPreview`, order submit — plus a "Choice coins bonus" line in the checkout summary and on the saved order. This also makes the same label true on `market.js` / `storefront.js` cards (no change needed there). Post-fix harness: Choice ৳2000 + plain ৳1000, balance 500, NOOK10 → sub 3000, coupon 300, bonus 20, coins 50, total ৳2690, spend 500, left 0; balance < 100 or toggle off → bonus 0. | `:161`, `:815`, `:886`, `:1553`, `:1661`, `:1678` |
| C2 | `todayStr()` now returns the Dhaka calendar day (UTC+6); `addCoins` history dates use `todayStr()` too (was a second, UTC-based date call). Harness: 05:30 and 07:00 Dhaka on the same day now map to the same date, so the 2nd check-in is blocked. | `:171`, `:138` |
| C3 | Wishlist +5 awarded once per product, tracked in new key `nook-market-coins-wishlist-awarded`. Harness: save/remove/save ×3 now yields +5, not +15. | `:1423` |
| C4 | Wallet Available list rebuilt: NOOK10, then all 3 store coupons, then product + seller coupons — no cap; all 15 shown. | `:961` |
| C5 | `card()` / `tiles()` gained a wishlist mode: wishlist cards now have Add to cart (`add-quick`) + Remove (new `unsave` action, repaints the tab). | `:295`, `:1432` |
| C6 | Messages tab now shows each draft's date, a Delete button (new `delete-message` action), and any seller replies from the matching `TH-DRAFT-<id>` thread with a "Seller replied" badge (seeded threads for other buyers are never shown). Drafts are now saved with `at: todayStr()`. | `:1027`, `:1437`, submit handler |
| C7 | Followed tab shows `followers + 1`, matching the PDP. | `:1047` |
| C8 | `appliedCoupons` pruned at load to codes present in `allCoupons()`; stale codes no longer occupy a stack slot. | `:86` |
| C9 | Applied-coupon line shows "needs ৳X subtotal" when the discount is ৳0 for that reason, and "no longer available" for unknown codes. | `:845` |
| C10 | `apply-coupon` handler rejects unknown codes with a notice and no navigation; checkout clipped-chips render only known codes. | `:1311`, `:892` |
| C11 | `confirm-delivery` handler now returns early (with a notice) if already confirmed. | confirm-delivery handler |
| C12 | Coins wallet: "How to earn" now lists Confirm-delivery +5 and the Choice 1% bonus (with the 100+ rule); balance shows its ৳ value ("Worth ৳X off at checkout"); "Daily visit +10 awarded today ✓" line when applicable. | `:978` |
| C13 | Wishlist + Recently-viewed empty states gained a "Browse products" CTA. | `:1004`, `:1012` |
| C14 | Save-button label swap uses `local()` so the Bangla UI stays Bangla. | save handler |
| C15 | Overview tiles: "Wishlist · N" and "Coupons · N clipped". | `:1053`, `:1056` |
| C16 | `followedStores` filtered at load to known store ids (static ∪ seller-registered) with storage written back when pruned; followed tab renders registered stores too. | `:89`, `:1047` |
| C17 | Profile form gained optional Email (`type=email`) and Phone (`type=tel`) fields plus a "Saved on this device only — there is no Nook account or sign-in" note. | `:1017` |
| C18 | "Use my coins" checkbox moved above the Total line in the checkout summary. | `:892` |
| C19 | Wallet terms line (new `couponTerms()`) shows the cap, e.g. NOOK10 "10% off · min ৳0 · max ৳500 off". | `:958` |
| C20 | Clipped codes that no longer exist render as "No longer available" with Remove only (no fake 0% terms, no Apply). | `:961` |
| C21 | Wallet now states honestly: "Demo coupons have no expiry date." | `:961` |
| C22 | Followed tab rating line aligned to the PDP pattern (★★★★★ + numeric + feedback %). | `:1047` |

## Remaining items (with why)

| # | Item | Severity | Why not fixed here |
|---|---|---|---|
| R1 | **Address book missing** (D7/G3): no saved addresses; checkout address is typed fresh every order | major | Feature build, not a fix: needs a profile-tab address UI + a checkout address selector + order linkage. Checkout-selector work overlaps the cart/checkout slice. Proposal: new `nook-market-addresses` list (label, recipient, phone, address, city, default), "Delivery addresses" tab in `accountPage()`, checkout `<select>` prefilled from it with "add new" fallback. Not faked: nothing in the UI now pretends an address book exists. |
| R2 | **Saved payment methods missing** (D8/G4) | major | Needs a Payment tab (demo masked cards/wallets, no real numbers) + checkout selector. Until then the header "Payment" link misleads (see P2). |
| R3 | **Notifications centre missing** (G7) | major | Nothing generates order/price-drop/coupon notifications; building the centre needs event sources first. Notification toggles without it would be fake UI. |
| R4 | **No Settings tab** (G8) | major | Language lives in the header; notification/privacy prefs need R3 + a real prefs store. See P3 for the honest interim label fix. |
| R5 | Coupon expiry model | minor | No `expires` field exists in product/store/seller coupon data; adding one needs a data-model change in `suite-data.js`/`catalog.js` + seller discounts. Wallet copy now discloses the demo position instead. |
| R6 | Welcome deal / first-order-only coupon (F4) | minor | Needs order-count gating (first order only) — a rule change, not a display fix. NOOK10 remains the welcome offer. |
| R7 | Gift cards | minor | Out of slice scope; needs new buy/redeem flows. |
| R8 | Coins never expire; history has no per-entry running balance | minor | Documented as demo behaviour in the wallet ("Coins don't expire in this demo"); expiry needs a policy decision, not a guess. |
| R9 | Profile avatar | minor | Needs image-upload handling; deferred. Name/email/phone/city are all stored. |
| R10 | Message Delete removes the buyer's inbox copy only; a thread already surfaced in Seller Center stays there | minor | Seller-side data owned by `seller.js`; local delete cannot unsend. Disclosed in code comment + here. |
| R11 | Followed stores show no new-arrivals/deals info and no sorting | minor | Design gap; needs per-store "new since follow" data that doesn't exist. |
| R12 | Legacy `coupon` variable is written but never read (`couponValue()` uses `appliedDiscount()`) | minor | Dead, harmless; left untouched to keep the diff small while worker 3's PDP proposals (which touch nearby lines) are pending with the lead. |
| R13 | Stacking sums each coupon on the full subtotal, not sequentially | design | Deliberate demo rule, consistent everywhere; changing it would alter every displayed discount. If the lead wants sequential stacking, it is a one-line change in `appliedDiscount()` + copy updates. |
| R14 | `deliveryRange()`/`fmtDay()` use VM-local dates while coins now use Dhaka dates — delivery-date display can be off by a day near midnight | minor | Delivery text belongs to the checkout/shipping slice; flagged for that worker/lead rather than changed here. Proposal: one shared Dhaka-day helper used by both `todayStr()` and `deliveryRange()`. |
| R15 | Header "Disputes" links to the protection FAQ page, not the actual dispute list (Orders → Returns tab) | minor | Shared-file link fix, see P1. |

## Shared-file fix proposals (exact file/line/old/new — not applied; other workers own these files)

- **P1 — `public/market-assets/storefront.js:109` (Disputes link):**
  - Old: `          <a href="${url("protection")}">${label("Disputes")}</a>`
  - New: `          <a href="${url("orders", { tab: "returns" })}">${label("Disputes")}</a>`
  - Why: disputes are listed under Orders → Return requests; the protection page is only the FAQ.
- **P2 — `public/market-assets/storefront.js:104` (Payment link; depends on R2):**
  - Old: `          <a href="${url("account")}">${label("Payment")}</a>`
  - New: `          <a href="${url("account", { tab: "payment" })}">${label("Payment")}</a>`
  - Plus a new `payment` tab in `suite.js` `accountPage()` (tabs array + a `paymentTab()` rendering demo masked cards/wallets from a new `nook-market-payments` key, with add/remove; no real numbers). Do not just repoint the link without the tab — an unknown tab falls back to Overview, which is the current misleading behaviour.
- **P3 — `public/market-assets/storefront.js:105` (Settings mislabel):**
  - Old: `          <a href="${url("account", { tab: "profile" })}">${label("Settings")}</a>`
  - New: `          <a href="${url("account", { tab: "profile" })}">${label("Profile")}</a>`
  - Why: the target is the Profile tab; there is no Settings tab (R4). Honest label until a real Settings tab exists.
- **P4 — `public/market-assets/storefront.js:100` (My Coins link): no action.** At scan start it pointed at `url("account")` (overview); a concurrent worker fixed it mid-scan to `url("account", { tab: "coins" })` — verified present at 01:31 Dhaka. This worker did not edit `storefront.js`.
- **P5 — `public/market-assets/market.js:449` + `storefront.js:424` ("Extra 1% off with coins" labels): no action.** They are now true via the `choiceBonus()` implementation in `suite.js` (C1); no change needed in either file.
- **P6 — `public/market-assets/suite.css` (optional polish, not required):** wishlist action rows reuse `.pdp-shortcuts`; if the lead wants tighter spacing, add `.wishlist-actions { padding: 0 12px 12px; }`. No CSS was edited by this worker.
- **P7 — `public/market-assets/seller.js`: no action.** Buyer drafts already surface as `TH-DRAFT-*` threads (`seller.js:307–318`, verified by read); seller replies in those threads are now surfaced buyer-side by C6.

## Cross-slice notes for the lead

- **Line-shift warning:** `suite.js` grew 1618 → 1700 lines (+82 net) from this slice's fixes. Worker 3's `suite.js` line numbers in `scan/nook/03-product-pages.md` (e.g. F1 `:421`, F7 `:119–130`) are therefore stale — apply its proposals by exact old-text match, not by line number. Nothing in worker 3's proposal list conflicts with this slice's edits except F11 (hardcoded ★★★★★): this slice's followed-tab fix (C22) deliberately mirrors the existing PDP pattern, so F11 remains the single place to fix star rendering everywhere.
- **Read-only re-verification of slice 03's `market.js` fixes (no edits made):** F2 cart-cap — confirmed (`market.js:128` clamps at load with `maxPerShopper`/`stockFor`); F12 stars — confirmed (dynamic `stars()` helper `:98–101`, used in strips `:261` and cards `:446`); F20/F21 — confirmed (strip ratings present; stale cart quantities clamped/dropped at load). `node --check market.js` passes.
- **New localStorage key:** `nook-market-coins-wishlist-awarded` (array of product ids that already earned the +5). No migration needed; absent key = no awards yet, which is correct for existing users.
- **Harness note:** scenario D in the post-fix harness (balance 10000, sub ৳100 Choice item) yields coins ৳44 — the 50% cap (`floor(89 × 0.5) = 44`) binds, not the balance; spend is 440 coins at the exact 100 = ৳10 rate. This is correct, not a rounding bug.

## Verification

- `npm run check` (all 13 files incl. `suite.js`) — pass. `node --check public/market-assets/suite.js` — pass.
- `curl` (local only): `?view=account` + all 8 tabs (`overview/saved/profile/messages/coupons/coins/followed/recent`), `?view=orders`, `?view=checkout`, `suite.js` — all HTTP 200, before and after the edits; the edited `suite.js` is served live (new identifiers `choiceBonus`, `coins-wishlist-awarded`, `delete-message`, `unsave` present in the served file).
- Pre-fix harness (`/tmp/coins-harness.mjs`, kept out of the repo): confirmed T1/T2 core math correct; T3 UTC-day double check-in; T5 farming (+15 for 3 save cycles); T6 wallet dropping URBAN5/FORMA8/COMMON5; T7 no 1% implementation.
- Post-fix harness (`/tmp/coins-postfix.mjs`, kept out of the repo): all four total sites agree on the new formula across 4 scenarios (incl. cap-binds and balance < 100); farming yields +5; same-Dhaka-day double check-in blocked; wallet lists all 15 coupons including store coupons.
