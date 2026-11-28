# Worker 8 — Design system + theme consistency

- **Scope:** `public/market-assets/market.css`, `public/market-assets/suite.css` ONLY (exclusive ownership; no other file edited).
- **Date:** 2026-11-28 (scan pass). Server left live throughout; never stopped/restarted.
- **Load order (both pages):** `market.css` → `suite.css` → `storefront.css` (`index.html:19-22`, `commerce.html:8-10`). Later files win ties, so cross-file duplicates were checked against this order.
- **Counts:** Found **35** · Fixed **21** · Remaining **14** (all non-blocking: accepted deviations, verified-OK, or deferred naming/cleanup debt).
- **Verification:** `curl` 200 on `/`, `/commerce.html`, `/404.html`, both CSS files, `storefront.css`, `market.js`, `suite.js`; braces balanced (market 275/275, suite 430/430); served CSS contains new tokens (`var(--ink)` ×37 in market.css, `var(--red-dark)` in suite.css); post-sweep residual hex outside `:root` is only `#fff` / `#000` / `#00000069`.

## Method

Read both files fully (market.css 1,352 lines pre-fix; suite.css 1,518), grepped all of `public/` for off-theme values (`#91132e`, gold, wrong reds/greens, maroon tints, non-token greys), traced every component class, computed WCAG contrast for all text/background pairs, and checked responsive behaviour at 360–480 px breakpoints. "Gold" hits in the codebase are product content only (`catalog.js` "Gold" colour variant, "gold-tone fittings", `"#4 Gold Jumbo Candle"` in `extra-products.js`) — not styling. No `#91132e` anywhere. Stars are black (`.stars { color: #191919 }`, suite.css) — no gold stars.

## Found issues

Line numbers are **pre-fix** (original file). Severity: critical / major / minor / design.

| # | Issue | Sev. | File / line |
|---|---|---|---|
| 1 | `.solid` CTAs inside suite pages rendered **7px radius, 38px** — `.suite-main .solid, .suite-form .solid` overrode market.css black pill (999px/42px). Affected every PDP/cart/checkout/account/seller primary CTA. | critical | suite.css ~164–176 |
| 2 | Empty-cart primary CTA **red** (`.empty-cart .solid { background: var(--red) }`); secondary `.quiet` rendered **solid black** — hierarchy inverted, black=CTA rule broken. | critical | suite.css ~1434–1435 |
| 3 | Coupon CTAs red: `.coupon-copy` and `.coupon-chip button` used `background: var(--red)` (black=CTA rule). | major | market.css ~1138, ~1202 |
| 4 | `.coins-note` gold-brown `#b7791f` in market.css; **3.64:1** on white (fails AA) and off-palette. Suite.css already had green. | major | market.css ~1074 |
| 5 | Pre-repaint maroon tints: shadows `#25101826/#25101833`, backdrops `#21181c69`. | major | market.css ~742, ~1290, ~1320, ~1331, ~1334 |
| 6 | Pink-grey `#f2eeef` for `.suite-badge` bg and `.choice-toggle` bg — off-palette warm grey. | major | suite.css ~199, ~492 |
| 7 | `.facet-check` defined twice as a plain class (gap 4px vs gap 7px + weight 400); later def silently won everywhere, first def dead. | major | suite.css ~1193 vs ~1405 |
| 8 | `.suite-footer` defined twice; first block's `display:flex`/gap dead under second block's `display:block`. | major | suite.css ~227 vs ~1452 |
| 9 | `--radius` mismatch: market 10px vs suite 11px; suite `:root` wins (loads later), market value dead. | major | market.css ~25; suite.css ~16 |
| 10 | suite.css uses `var(--paper)` (seller-filters, inputs) but never defined it — worked only because market.css loads first. | major | suite.css ~1319–1327 |
| 11 | `.save-line` / `.coins-note` cross-file mismatch (market 11px/700 vs suite 12px/750); suite values won on pages loading both, market values misleading. | major | market.css ~1067–1077 |
| 12 | No-op hover rules: `.product-card:hover { border-color: transparent }` (border already 0); `.mini-card:hover`, `.account-tile:hover`, `.quiet:hover` set `border-color: var(--line)` = base value. | minor | market.css ~586; suite.css ~183, ~663, ~860 |
| 13 | Missing hover states: `.variant`, `.preset`, `.pager a`, `.result-pages a`, `.sub-chip`, `.rich-card`, `.strip-card`. | minor | suite.css ~465–1412; market.css ~1155 |
| 14 | Missing `flex-wrap` on `.section-head`, `.suite-heading`, `.search-toolbar`, `.choice-strip` — overflow risk at 360px. | minor | market.css ~293, ~1101; suite.css ~127, ~1405 |
| 15 | `.coupon-tiles` stayed 2-col down to 360px (~160px tiles; code + Copy button squeeze). | minor | market.css ~1356 (650px mq) |
| 16 | suite.css had no `prefers-reduced-motion` handling (`.pdp-photo img` 0.18s transition). Market.css already had one. | minor | suite.css (absent) |
| 17 | `.detail-photo` radius 8px vs ~12px image standard. | minor | market.css ~768 |
| 18 | Off-token literal greys/tints: `#6d6565` placeholder, `#444` footer links, `#555` badge border, `#d8d8d8`/`#b0b2b7` on-black text, `#fafafa` footer bg, `#3a3a3a` seller-banner-grey, `#f3e3a1` choice-strip border, `#e6f4ec` seller-welcome, `#b00020` seller-alert text. | minor | market.css ~171, ~1247, ~1255, ~1278, ~1178, ~1252; suite.css ~713, ~1458, ~1477, ~1486, ~1510 |
| 19 | Near-black inconsistency: `#181818` (6×) vs `#191919` — invisible 1-step difference, two "blacks". | minor | market.css ~181; suite.css ~1474, ~1501, ~1504, ~1515 |
| 20 | `.suite-badge.red` text red on pale pink **3.83:1** (fails AA for 10px bold). Used by seller quality-score badges (`seller.js:121,568`) and `suite.js:268`. | minor | suite.css ~206–209 |
| 21 | Literal hex instead of palette tokens at ~90 sites across both files (same values, no token). | minor | both files, passim |
| 22 | Brand-red contrast (accepted): `#f00633` on white **4.39:1** (just under AA 4.5 for normal text); white on `#ff0054` **3.90:1**, white on `#fd384f` **3.59:1** (9px bold badges); `#fd384f` on black **4.90:1** (passes). Measured AliExpress colours. | design | market.css ~653, ~1057; suite.css ~1411 |
| 23 | Bordered cards (`.deal-card`, `.strip-card`, `.mini-card`, `.rich-card`, `.surface`, `.facet-shell`: 1px `var(--line)`) vs brief's "borderless white cards". | design | both files, passim |
| 24 | 9px badge text (`.offer`, `.card-label`, `.superdeals-badge`) + 10px labels — very small, but bold and short. | design | market.css ~656, ~1047, ~1057 |
| 25 | `--red-deep` is a misleading token name — it is black `#191919`, not red. | design | both `:root` |
| 26 | `.deal-card strong` / `.deal-card small` rules split across two blocks each — confusing, not conflicting. | design | market.css ~471–522 |
| 27 | `.seller-bubble small` at `opacity: 0.65`, 10px — reduced effective contrast for chat timestamps. | design | suite.css ~1502 |
| 28 | Bricolage `@font-face` declared at the end of suite.css (legal, unconventional placement). | design | suite.css ~1290 |
| 29 | `.suite-footer small { margin-left: auto }` left over from the flex era — dead under `display:block`. | design | suite.css ~237 |
| 30 | `--ax-blue: #cae1ff` defined, never used anywhere (top-deals card token, reserved). | design | market.css ~24 |
| 31 | `--ax-pinkhot` defined in suite `:root` but unused in suite.css (only market `.offer` uses it). | design | suite.css ~14 |
| 32 | `.floating-rail` fixed at right edge (48px wide ≤650px) can overlay content on narrow PDP. | design | market.css ~1288–1314 |
| 33 | `.deal-card:hover` background overrides (`strong` → cream, `.deal-type` → red-soft) are convoluted but an intentional hover highlight. | design | market.css ~495–509 |
| 34 | `.footer-seo` defined in both files with different props — verified complementary (market: padding/border/typography; suite: max-width/margins), not conflicting. | design | market.css ~1282; suite.css ~1454 |
| 35 | `.trend` 7-column chart has no ≤650px override — verified: ~40px/col at 360px, 10px day labels fit. | design | suite.css ~958–972 |

## Fixed (21)

Post-fix line numbers. All changes are in the two owned files only.

| # | Fix | File / line (post-fix) |
|---|---|---|
| 1 | Shared button rule now `border-radius: 999px; min-height: 42px` — all suite CTAs are black pills, matching market `.solid`. | suite.css ~170–178 |
| 2 | Deleted red/black colour overrides on `.empty-cart .solid/.quiet`; kept sizing-only rule (pill, 10px 22px). Primary now inherits black `.solid`, secondary inherits white `.quiet`. | suite.css ~1430–1431 |
| 3 | `.coupon-copy` and `.coupon-chip button` background `var(--red)` → `var(--ink)`; added `.coupon-chip button:hover { background: #000 }`. | market.css ~1139–1149, ~1204–1215 |
| 4 | market `.coins-note`: `#b7791f` → `var(--ax-green)`, weight 650 → 700 (matches suite). | market.css ~1077–1081 |
| 5 | Maroon tints neutralised: shadows → `rgb(25 25 25 / 0.15)` / `rgb(25 25 25 / 0.2)`; backdrops `#21181c69` → `#00000069`. | market.css ~743, ~1298, ~1328, ~1339, ~1342 |
| 6 | `#f2eeef` → `var(--tile)` (`.suite-badge`, `.choice-toggle`). | suite.css ~205, ~488 |
| 7 | Scoped the duplicates: `.facet-shell .facet-check` (gap 4px) vs `.search-facets .facet-check` (gap 7px, weight 400). | suite.css ~1189, ~1401 |
| 8 | Merged `.suite-footer` into a single block (display block + border-top/background/colour/font-size from the old first block); deleted the dead flex block. Computed rendering unchanged. | suite.css ~1448 |
| 9 | `--radius` unified to **12px** in both files (also matches "~12px" image standard). | market.css ~28; suite.css ~21 |
| 10 | Added `--paper: #fff` to suite `:root` (plus `--ax-green-soft`, `--red-dark`, `--on-dark`, `--on-dark-dim`). | suite.css ~16–20 |
| 11 | market `.save-line` unified to suite values (12px/750); `.coins-note` unified (see #4). | market.css ~1071–1081 |
| 12 | Removed dead `.product-card:hover`; `.mini-card:hover`, `.account-tile:hover`, `.quiet:hover` border now `var(--ink)`. | suite.css ~189–191, ~663–664, ~859–861 |
| 13 | Added hover `border-color: var(--ink)` for `.variant`, `.preset`, `.pager a`, `.result-pages a`, `.sub-chip`, `.rich-card` (suite, appended block) and `.strip-card` (market). | suite.css ~1517–1522; market.css ~1363–1365 |
| 14 | Added `flex-wrap: wrap` to `.section-head`, `.choice-strip` (market) and `.suite-heading`, `.search-toolbar` (suite). | market.css ~293, ~1101; suite.css ~127, ~1405 |
| 15 | `.coupon-tiles` → 1 column at ≤480px. | market.css ~987 (480px mq) |
| 16 | Added `prefers-reduced-motion` block to suite.css (`.pdp-photo img { transition: none }`). | suite.css ~1523–1525 |
| 17 | `.detail-photo` radius 8px → 12px. | market.css ~768–773 |
| 18 | Off-token literals tokenised (new tokens in `:root`): `#6d6565`/`#444`/`#555`/`#3a3a3a` → `var(--muted)`; `#d8d8d8` → `var(--on-dark)`; `#b0b2b7` → `var(--on-dark-dim)`; `#fafafa` → `#fff` (matches suite footer); `#f3e3a1` → `var(--ax-cream-line)`; `#e6f4ec` → `var(--ax-green-soft)`; `#b00020` → `var(--red-dark)` (kept: passes contrast, brand red does not on pale pink). | market.css `:root` ~25–27, ~1109, ~1183, ~1260, ~1263, ~1278, ~1280; suite.css `:root` ~16–19, ~709, ~1458, ~1473, ~1482, ~1506 |
| 19 | All `#181818` → `var(--ink)` (one black now). | both files (sweep) |
| 20 | `.suite-badge.red` colour → `var(--red-dark)` (**6.38:1** on pale pink, passes AA). | suite.css ~212–215 |
| 21 | Mechanical token sweep (~90 same-value replacements): `#191919`→`var(--ink)`, `#f00633`→`var(--red)`, `#fd384f`→`var(--ax-super)`, `#ff0054`→`var(--ax-pinkhot)`, `#018942`→`var(--ax-green)`, `#fbea9c`→`var(--ax-yellow)`, `#feebeb`→`var(--red-soft)`, `#fff6dd`→`var(--ax-cream)`, `#f5f5f5`→`var(--tile)`, `#e5e5e5`→`var(--line)`, `#606472`→`var(--muted)`. `:root` definitions untouched; verified no undefined `var()` remains and no `var()` is unclosed/double-closed (the `calc(... (var(--deal-size) ...))` hits are correct nested closes). | both files |

## Remaining (14) — with why

| # | Item | Why left |
|---|---|---|
| 22 | Brand-red contrast (4.39 / 3.90 / 3.59:1) | Measured AliExpress palette; darkening the brand red would break the core standard. Prices/badges are bold, short text. Accepted deviation. |
| 23 | Bordered cards vs "borderless" brief | White cards on a white page need the 1px `#e5e5e5` delineation; removing borders would hurt usability. The actual product card (`.product-card`) IS borderless (`border: 0`). Kept deliberately; brief wording vs measured reality — lead to confirm. |
| 24 | 9px badge text | AliExpress-matched badge sizing; bold + 1–2 words. Kept. |
| 25 | `--red-deep` misleading name | Renaming would churn every usage across all three CSS files + any JS referencing it. Naming debt only; value is correct. |
| 26 | `.deal-card strong/small` split rules | Harmless duplication; merging risks touching hover behaviour. Cleanup deferred. |
| 27 | `.seller-bubble small` opacity 0.65 | Timestamps only; raising opacity changes chat look. Minor; left for lead call. |
| 28 | Bricolage `@font-face` at end of suite.css | Legal CSS, works. Cosmetic placement only. |
| 29 | `.suite-footer small { margin-left: auto }` dead | Harmless one-liner under `display:block`. Left to avoid churn. |
| 30 | `--ax-blue` unused | Reserved token for the top-deals card (`#CAE1FF` in the brief). Keep. |
| 31 | `--ax-pinkhot` unused in suite.css | Kept for cross-file token parity. |
| 32 | Floating rail on narrow screens | Standard floating-rail pattern; no overflow defect found, only possible transient overlap. Kept. |
| 33 | `.deal-card:hover` bg overrides | Intentional hover highlight. Kept. |
| 34 | `.footer-seo` dual definition | Verified complementary, not a conflict. No action. |
| 35 | `.trend` no mobile override | Verified fits at 360px. No action. |

## Contrast table (computed, WCAG)

Pass = ≥4.5:1 normal text. Brand-red exceptions are #22 above.

| Pair | Ratio |
|---|---|
| `#606472` muted on white / `#f5f5f5` / `#fff6dd` | 5.89 / 5.41 / 5.47 — pass |
| `#191919` ink on `#fbea9c` Choice yellow | 14.53 — pass |
| `#018942` green on white / on cream | 4.51 / 4.18 — pass on white; 4.18 marginal on cream (ship-note 11px bold — noted, kept: green-on-cream is the measured pairing) |
| `#b0b2b7` on black / `#d8d8d8` on black | 8.29 / 12.34 — pass |
| `#b00020` on `#feebeb` (seller-alert) | 6.38 — pass |
| `#6d6565` placeholder on white (pre-fix) | 5.68 — passed, still tokenised to muted |
| `#444` on `#fafafa` (pre-fix footer) | 9.33 — passed, still tokenised |
| `#f00633` on white | 4.39 — marginal fail, accepted (#22) |
| `#f00633` on `#fff6dd` (choice-strip-more) | 4.08 — marginal fail, accepted (#22) |
| `#fd384f` on black (SuperDeals headings) | 4.90 — pass (large/bold) |
| `#b7791f` coins on white (pre-fix) | 3.64 — FAIL, fixed to green |

## Responsive checks (read from CSS, 360px reasoning)

- Header: search drops to full second row ≤760px both headers; top-action labels hide to icons (market) — icon-only buttons at mobile, labels still in DOM.
- Sidebar nav becomes 3-col grid ≤760px; category links wrap (no nowrap) — OK.
- Grids step down cleanly: product 6→5→4→3→2 cols; suite 6→4→2; directory/supplier 4→3→2; metric 4→2; PDP 3-col→2-col→1-col; seller layout 210→158→1-col (sidebar becomes 125px scroll strip).
- Tables: `.table-wrap { overflow: auto }` + nowrap cells — OK. `.commerce-table th` grey header on tile — OK.
- Dialogs: cart drawer `min(100vw,425px)` full-height; choice dialog `min(92vw,480px)` — OK.
- Toast `max-width: calc(100vw - 20px)` — OK. Floating rail / back-to-top fixed, no overlap with each other (rail centred, button bottom).
- `.deal-grid` mobile uses `--deal-size: max(124px, 35cqi)`, 5-card cycle, animation 20s — OK; `:has(:focus-visible)` keyboard fallback and `prefers-reduced-motion` fallback both present in market.css.
- Checked, no defect: `.trend` at 360px (#35), `.cart-line` 46px thumb at ≤650px, `.search-layout` facets stack at ≤760px, `.review-histogram` stacks at ≤760px, `.footer-columns` 2-col at ≤1150px.

## Checked, no issue

- No `#91132e` / maroon (other than the fixed tints in #5) anywhere in `public/`.
- No gold stars: `.stars` is `#191919`; "gold" is product content only.
- Focus: global `:focus-visible` 2px red outline; `.featured-deal:focus-visible` white outline on black; `.search:focus-within` black outline; `.deal-card:focus-visible` inset offset.
- Header/footer theming consistent: white sticky header, black SuperDeals head, black footer-app banner, white footers with `#e5e5e5` top border.
- Font stacks: Jakarta variable (200–800) body, Bricolage display for `h1`/section heads; weights 650–800 used are within the variable range.
- JS inline colours checked (no CSS fix needed): `suite.js:766` SVG cart icon `#f5f5f5`/`#191919` (on-theme); `seller.js:730` logo-colour options `#181818`/`#F00633`/`#018942` (on-palette user choices).
- `!important` only for `[hidden]` and reduced-motion — fine. No floats. `z-index` scale sane (top 3, toast 4, rail/back-to-top 40, dialogs native top layer).

## Shared-file fix proposals (NOT my files — lead to apply)

### `public/market-assets/storefront.css` (worker 1's file — read-only re-verification done, file untouched, mtime unchanged)

| File:line | Old | New |
|---|---|---|
| storefront.css:108, :167, :255, :284, :817 | `color: #201c1d;` | `color: #191919;` |
| storefront.css:136 | `color: #111;` (in a rule near `:136`) | `color: #191919;` |
| storefront.css:140 | `.market-nav .all-categories-btn:hover { background: #ebebeb; color: #111; }` | `background: #f5f5f5; color: #191919;` |
| storefront.css:156, :218, :231, :387, :754, :806 | `border: 1px solid #eee;` (incl. `border-right` / `border-bottom` variants) | `border: 1px solid #e5e5e5;` (same side) |
| storefront.css:189 | `.market-drawer::backdrop { background: #21131881; }` | `background: #00000081;` |
| storefront.css:239, :245 | scrollbar `background: #c9c9c9;` / `scrollbar-color: #c9c9c9 transparent;` | `#606472` (muted token; `#e5e5e5` would be too faint for a thumb) |
| storefront.css:260 | `.mega-row .glyph { … color: #6b6163; }` | `color: #606472;` |
| storefront.css:271 | `.mega-row .mega-chevron .glyph { … color: #9a8f91; }` | `color: #606472;` |
| storefront.css:481 | `color: #331421;` | `color: #191919;` |
| storefront.css:482 | `border: 1px solid #dfd2d5;` | `border: 1px solid #e5e5e5;` |
| storefront.css:485 | `box-shadow: 0 2px 8px #3914211a;` | `box-shadow: 0 2px 8px rgb(25 25 25 / 0.1);` |
| storefront.css:157, :175, :219, :750, :802 | `box-shadow: … #2510182e / #25101835 / #25101833;` | same shadow with `rgb(25 25 25 / 0.18)` / `rgb(25 25 25 / 0.21)` / `rgb(25 25 25 / 0.2)` respectively |
| storefront.css:543–545 | `.department-tile:nth-child(2/3/4) .department-image { background: #eaece4 / #f7ead7 / #f3e7f2; }` | `background: #f5f5f5;` — OR keep as deliberate pastel category tints (lead call; they are the only pastels in the file) |
| storefront.css:598 | `.result-action.result-bulk:hover { background: #f7de7e; border-color: #f7de7e; }` | `background: #fbea9c; border-color: #fbea9c;` (Choice yellow) |
| storefront.css:611 | `.pdp-photo { background: #f8f6f6; }` | `background: #f5f5f5;` |
| storefront.css:621 | `.buy-box [data-do="buy-now"].quiet:hover { background: #fbdcdc; }` | `background: #feebeb;` |
| storefront.css:784 | `background: #006a4e;` | `background: #018942;` (wrong green) |
| storefront.css:794 | `background: #f42a41;` | `background: #f00633;` (wrong red) |
| storefront.css:899 | `.store-grid .product-card { border: 1px solid #f0f0f0; }` | `border: 0;` (product cards are borderless per market.css) |

### `public/404.html` (not owned)

| File:line | Old | New |
|---|---|---|
| 404.html:24 | `a:hover { background: #f00633; }` | `a:hover { background: #000; }` (black CTA rule; red hover on a black button reads as a red CTA) |

### No action

- `catalog.js` / `data/extra-products.js` "gold" mentions are product names/descriptions (content, not theme).
- `suite.js:766`, `seller.js:730,291,1686` inline hex are on-palette (see "Checked" above).

## Read-only re-verification of another slice

- `storefront.css` (worker 1): re-read after my fixes; all off-theme values listed above are still present as found (none fixed by me — not my file, untouched, mtime `2026-11-27 19:28:59` unchanged). Its palette is otherwise largely on-theme (`#191919` ×29, `#f00633` ×4, `#fd384f` ×2). The proposals above are the complete delta I found.
