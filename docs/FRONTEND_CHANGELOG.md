# Frontend Changelog — Design v2 (2026-12-19)

## Decision

Mahin confirmed **full-width**; spec §8.1 1280px container overridden.
Rest of Design v2 spec implemented as CSS layers over the existing
static frontend (no framework change, no new dependencies).

## Files changed

- **New:** `public/market-assets/design-v2.css` (31KB, tokens/components),
  `design-v2-commerce.css` (73KB, header/home/footer/nav),
  `design-v2-shop.css` (96KB, card/listing/PDP/cart/checkout),
  `design-v2-account.css` (58KB, auth/account/seller/admin/affiliate/
  static). Combined ~47KB gzipped.
- **All 38 HTML shells** (`public/*.html` + `public/w/wholesale-*.html`):
  v2 stylesheet links added last in `<head>` (server auto-versions them).
- `public/index.html` + `public/market-assets/market.js`: fake
  "Ends in" midnight countdown removed (spec: no fake countdowns; no
  real deal-expiry data exists).
- `public/market-assets/home-redesign.css`: 3 `!important` blockers
  removed (utility-bar hide, nav-super/nav-sell colour, footer-link
  sizing) so v2 AA colours/targets win; approved peach theme kept.
- `public/sw.js`: CACHE_VERSION `nook-v174` → `nook-v175`; 4 v2 sheets
  added to SHELL_FILES precache.
- **Docs:** `FRONTEND_AUDIT.md`, `DESIGN_SYSTEM.md`, this file,
  `FRONTEND_TEST_REPORT.md`, `screenshots/after/*.png`.

## Pages redesigned (visually, via layers)

Home, categories directory, listing/search, product details, cart,
checkout, auth modal, account/orders/wishlist, seller storefront +
landing/dashboard, admin, affiliate (center/studio/shop/leaderboard),
static/legal/404, 25 wholesale department pages.

## Behavior preserved

All functionality, APIs, auth (Google/FB/email, admin allowlist+OTP),
routes/deep links, EN+BN i18n, cart/checkout logic, coupons OFF
(coupon UI de-promoted to neutral, render paths untouched), honest
empty states (1 real product, out of stock; SuperDeals "More deals
coming soon"), no fake reviews/discounts/sales. DB/secrets untouched.

## Notable fixes inside the layers

- Account layer token mismatch fixed (referenced nonexistent `--v2-*`
  names; now maps to real tokens).
- AA contrast: muted text, error text, rating colour, CTA orange.
- Class-collision landmines fixed (store-bar dark surface, seller
  banner, checkout address details, affiliate bottom-nav active state,
  admin/affiliate drawer breakpoint overflow, double gutters).
- Screenshot-QA fixes: hero trust-pill clipping, tile copy under
  photos, mobile header cart wrapping (390px and 320px), mobile trust
  pill stacking.

## Deferred (needs JS/markup or Mahin's decision)

True mobile filter drawer (focus trap/scrim), search debounce
150→250ms, mobile search overlay, bottom-nav wishlist item + hiding on
checkout/PDP/auth, footer accordions, hero carousel controls, coupon
render-path deletion, storefront inline-style removal (banner/avatar/
grid), toast top-right position, auth 440px card geometry (split modal
kept), image variants/srcset, JS bundle splitting. See audit A-01..A-20.
