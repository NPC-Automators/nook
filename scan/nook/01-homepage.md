# Nook Scan — 01 Homepage render + visual QA (Worker 1)

- Slice owner files: `public/index.html`, `public/market-assets/storefront.js`, `public/market-assets/storefront.css`
- Date: 2026-11-28. Server `http://localhost:3000/` verified live throughout (200, never stopped/restarted). No git push (no git repo in `~/workspace/nook`).
- Method: full read of all three owned files + `market.js` (read-only, renders most homepage content), `curl` of homepage + every homepage-linked route, image-existence audit of every catalogue/campaign image, static code-path audit for JS errors (no live browser available to this worker — visual confirmation needs a browser pass by the lead).

## Verified OK (checked, no action needed)

- All homepage-linked routes return HTTP 200: `/`, `/?department=deals`, `/?feed=best`, `/?feed=new`, `/?q=headphones`, `/?brand=Casio`, all 11 `/commerce.html?view=…` footer/header links, all JS/CSS/font assets, `/favicon.ico`, `/robots.txt`, `/sitemap.xml`, `/404.html`.
- All product images exist and are valid WEBP: 91 base catalogue ids + 104 extra ids, all 18 ids referenced by `market.js` campaigns/department tiles, and all 4 `-deal` variants actually requested (`f9204`, `s75`, `f17429`, `f47359` — `photo()` only requests `-deal` when a campaign has ≤ 2 ids, so the missing `-deal` files for other products are never requested). 200 files in `public/market-assets/products/`, 0 bad/empty.
- All icons used by `storefront.js` (`arrow-right`, `list`, `magnifying-glass`, `package`, `shopping-cart-simple`, `squares-four`, `storefront`, `x` + all 14 `deptIcons` values) exist in `icons.js`. All `var(--…)` used in `storefront.css` are defined (`market.css` `:root` or `storefront.css` `:root`). Bricolage font loads via `suite.css` `@font-face` (index.html loads it). `.deal-grid` has `container-type: inline-size` (market.css:356), so the `cqi` units in `storefront.css` resolve correctly.
- Mega-menu data sound: all 24 `aliExpressOrder` ids exist in `taxonomy.js` (46 departments); flyout sub-links use `home(id, sub)` and `discovery.js` parses the `sub` param; "Browse all departments" → `view=categories` exists; store page (`storefrontPageHTML`/`bindStorefrontPage`) has a real empty state, clamped pagination, and `aria-current` handling. Account-menu links verified against `suite.js` account tabs (saved/coupons/messages/profile/coins/recent all exist; orders `tab=returns` exists).
- No duplicate element ids in `index.html`. `node --check` passes on `storefront.js` (edited) and `market.js` (untouched).

## Found issues

| # | Issue | Severity | File / line |
|---|-------|----------|-------------|
| 1 | Search-by-image (camera) button rendered black like the submit button: `.search-image` (0,1,0) loses to `.market-search button` (0,1,1), so it got black bg + white icon and merged visually with the black search button | major | `storefront.css` ~§ Phase 3B |
| 2 | "More" nav menu never closed on outside click (only Categories / Account / Escape closed it) | major | `storefront.js` `bindStorefrontHeader`, document click listener |
| 3 | Mega menu moved focus to first row on every open, including mouse clicks (stray focus ring) | minor | `storefront.js` `openMegaMenu` |
| 4 | Mega menu did not return focus to "All Categories" on Escape close | minor | `storefront.js` `closeMegaMenu` / keydown handler |
| 5 | `renderFlyout` would throw on an unknown department id (`departments[-1]` destructured) | minor | `storefront.js` `renderFlyout` |
| 6 | Search-suggest click could be lost: input `blur` hid the dropdown after 150 ms, racing the click | minor | `storefront.js` `bindStorefrontHeader` suggest wiring |
| 7 | Image search silently did nothing when the filename had no usable words | minor | `storefront.js` image-search handler |
| 8 | "My Coins" account-menu link went to plain `account` (overview) instead of the coins tab | minor | `storefront.js` `storefrontHeader` |
| 9 | Mega-menu right edge not clamped: `left = button left` could push the panel off-viewport on a narrow/scrolled nav | minor | `storefront.js` `positionMegaMenu` |
| 10 | Category-strip overflow pass ran once at bind; font loading changing label widths afterwards was never re-measured (only resize re-ran it) | minor | `storefront.js` `layoutNavOverflow` |
| 11 | Dead duplicate `grid-template-columns` in first `.market-header-main` block (overridden later in the same file) | minor | `storefront.css` `.market-header-main` |
| 12 | No `<noscript>` fallback: whole homepage is JS-rendered, so no-JS users saw a blank page | major | `index.html` `<body>` |
| 13 | No Open Graph meta tags | minor | `index.html` `<head>` |
| 14 | Mobile (≤ 650 px) deal carousel: `storefront.css` sets `--deal-size: clamp(154px, 55cqi, 238px)`, overriding `market.css` ≤ 760 px `max(124px, 35cqi)` — ~1.8 cards visible, and in auto-rotate mode (`overflow: clip`) the strip cannot be swiped/scrolled until "Next offer" is pressed | design | `storefront.css` `@media (max-width: 650px)` vs `market.css` ~954 |
| 15 | Footer "Stay connected" links go to platform homepages (facebook.com, instagram.com, …) rather than any Nook profile | minor | `index.html` footer |
| 16 | Footer "Today's deals" and "SuperDeals" are two links to the identical URL (`/?department=deals#catalogue`) | minor | `index.html` footer |
| 17 | Account-menu "Payment" links to `account` overview, but `suite.js` `accountPage` has no payment tab | minor | `storefront.js` `storefrontHeader` + `suite.js` `accountPage` |
| 18 | Mega menu has no arrow-key navigation — keyboard users must Tab through all 46 department rows | minor | `storefront.js` `buildMegaMenu` |

## Fixed (13)

| # | What changed |
|---|--------------|
| 1 | `storefront.css`: camera button styles moved to `.market-search .search-image` (0,2,0) + `.market-search .search-image:hover`, which beat `.market-search button`; plain `.search-image` keeps only layout/border. White bg, dark camera icon, red on hover, as designed. |
| 2 | `storefront.js`: document click listener now also closes the More menu when the click is outside `.nav-more-menu` and `.nav-more` (the button's own toggle still works — it is inside `.nav-more`, so the close is skipped for that click). |
| 3 | `storefront.js`: `toggleMegaMenu(menu, event.detail === 0)` → `openMegaMenu(menu, keyboard)` focuses the first row only for keyboard opens. |
| 4 | `storefront.js`: `closeMegaMenu(menu, restoreFocus)`; the Escape keydown path passes `true` and focus returns to `.all-categories-btn`. Outside-click / scroll closes do not steal focus. |
| 5 | `storefront.js`: `renderFlyout` returns early when the department index is `< 0`. |
| 6 | `storefront.js`: `suggestBox` `mousedown` now `preventDefault()`s, so the input never blurs before the suggestion click dispatches. |
| 7 | `storefront.js`: image search with no usable filename words now focuses the search box instead of silently doing nothing. |
| 8 | `storefront.js`: "My Coins" now links to `url("account", { tab: "coins" })`. ("My Orders" left at `url("orders")` — verified correct.) |
| 9 | `storefront.js`: `positionMegaMenu` clamps the panel's right edge inside the viewport using `menu.offsetWidth`. |
| 10 | `storefront.js`: `document.fonts?.ready.then(layoutNavOverflow)` re-runs the nav-overflow pass once fonts settle. |
| 11 | `storefront.css`: removed the dead `grid-template-columns` line from the first `.market-header-main` block (7-track columns live in the later rule). |
| 12 | `index.html`: added a `<noscript>` message explaining JavaScript is required. |
| 13 | `index.html`: added `og:title`, `og:description`, `og:type` meta tags. |

Verification after fixes: `node --check public/market-assets/storefront.js` OK; `curl` 200 on `/`, `/?department=deals`, `/?feed=best`, `/?q=headphones`, `/?brand=Casio`, `storefront.css`, `storefront.js`. No live-browser visual check was possible from this worker — lead should eyeball the camera button, mega menu, and mobile carousel in a browser.

## Remaining (5)

| # | Why not fixed |
|---|---------------|
| 14 | Mobile carousel sizing/swipe is a design decision spanning two files (`storefront.css` 55cqi vs `market.css` 35cqi) and needs a visual call: align to 35cqi, or make ≤ 650 px a static swipeable strip (reduced-motion pattern) and hide/adjust the rotation button. Left for the lead; exact proposal below. |
| 15 | No Nook social profiles exist, so there is no correct destination to point at; removing the links vs keeping platform homepages is a product call. |
| 16 | Both links intentionally land on the same deals view (SuperDeals IS that view); only a copy/UX call can split them. |
| 17 | Needs a `suite.js` change (add a payment tab to `accountPage`) or a decision to retarget the link — outside this slice's files. Proposal below. |
| 18 | Arrow-key / roving-tabindex navigation for the 46-row mega menu is a larger a11y enhancement, not a bug; noted for a follow-up pass. |

## Shared-file fix proposals (exact, for the lead to apply)

**P1 — `public/market-assets/market.css`, ~line 954 (`@media (max-width: 760px)` block) vs `storefront.css` ≤ 650 px rule.** Decide one mobile deal size. Recommended: in `storefront.css`, old `--deal-size: clamp(154px, 55cqi, 238px);` → new `--deal-size: max(124px, 35cqi);` (matches the `market.css` value so ~3 cards show), and reduce the mobile `.deal-card` height in the same block, old `height: 252px;` → new `height: 210px;`. Verify visually in a browser at 390 px before keeping.

**P2 — `public/market-assets/market.css`, `@media (max-width: 650px)` (new rule).** Make the mobile hero strip swipeable instead of auto-rotating off-screen: old — (no rule); new —
```css
@media (max-width: 650px) {
  .deal-grid { overflow-x: auto; }
  .deal-grid .deal-track { display: block; width: var(--deal-cycle); animation: none; }
  .deal-grid .deal-repeat { display: none; }
}
```
(same pattern as the existing `prefers-reduced-motion` block). The "Next offer" button still works in this mode (manual scroll). Alternatively keep auto-rotate and accept the 55cqi sizing — lead's call.

**P3 — `public/market-assets/suite.js`, `accountPage()` tabs list (~line 932).** Either add a payment tab, old `["followed", "Followed stores"],` → new `["followed", "Followed stores"],\n    ["payment", "Payment"],` plus its tab content, or retarget the header link in `storefront.js` `storefrontHeader`, old `<a href="${url("account")}">${label("Payment")}</a>` → new `<a href="${url("account", { tab: "profile" })}">${label("Payment")}</a>` (profile tab holds account settings today).

## Re-verification of other slices

None available: `~/workspace/nook/scan/nook/` was empty when this slice ran (no other slice notes to check read-only yet).
