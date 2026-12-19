# Nook — Frontend Audit (Design v2, Phase 0)

> Spec: `nook-design-v2-spec.md` §02, §03, §45 Phase 0, §46.
> Audited: 2026-12-19 (Asia/Dhaka), against the working tree at
> `~/workspace/nook` and the live site. Live service worker: **v174**
> (`nook-v174`, verified in local `public/sw.js` and in the live
> `https://nook.npcautomators.com/sw.js` response).
> Status of every issue below: **Open** unless stated otherwise. This
> document is the Phase 0 deliverable only; it does not claim any
> redesign phase is implemented.

---

## ⚠️ USER OVERRIDE — FULL-WIDTH LAYOUT (read first)

**Mahin confirmed FULL-WIDTH layout. The spec's 1280px container
(§8.1 and any other fixed max-width container rule in the spec) does
NOT apply to Nook.**

- Content runs edge-to-edge behind responsive gutters, as the current
  live design already does (`body.rd-home .workspace`,
  `.market-header-main`, `.home-nav`, `.footer-main` are
  `max-width: none` in `public/market-assets/home-redesign.css`;
  `.workspace` is `width: calc(100% - 48px)` in `market.css`;
  `.suite-main` is gutter-padded with no width cap in `suite.css`).
- Every later phase (tokens, container, header, grids, dashboards)
  must be built full-width. Any audit finding, token, or component
  that assumes a centered 1280px column is wrong for this project
  and must be reworked, not shipped.
- The two partial Design v2 stylesheets already on disk
  (`design-v2.css`, `design-v2-account.css`, both **unlinked** — see
  §9) already encode this override in their headers; keep it when
  they are wired in.
- Existing capped surfaces that predate the override
  (`.af-content { max-width: 1440px }` in `affiliate.css`,
  `.ord-layout { max-width: 1320px }` in `suite.css`,
  `seller-landing.css` 1440px) are recorded as findings (A-14), not
  as the target pattern.

---

## 1. Repository architecture summary (§46)

No framework. No build step. No bundler, no TypeScript, no Tailwind,
no component library, no npm dependencies at all.

| Layer | Reality |
|---|---|
| Frontend | Static HTML/CSS/vanilla JS (ES modules) in `public/`. Server-rendered shells + client-rendered views via template strings and `innerHTML`. |
| Frontend server | `server.mjs` — single Node file, 283,311 bytes, `node:http` only, port 3000 (`PORT` env). Static file serving, host-based portal routing, `/api/*` + `/uploads/*` reverse proxy, SEO meta injection, sitemap/robots generation, gzip, ETag/range, security headers/CSP, versioned asset URL rewriting (`/market-assets/nook-v174/…`). |
| Backend | Rust (Axum 0.7 + SQLx 0.8 + SQLite) in `backend/`, port 3001 (`BACKEND_URL`, default `http://localhost:3001`). Not audited here beyond the API contract the frontend calls. |
| Package manager | npm, but `package.json` (`nook-storefront`, `"type": "module"`, engines Node ≥18) declares **zero dependencies** and there is **no lockfile** in the tree. Scripts: `start` (`node server.mjs`), `test` → `check`, `check` (syntax-check only, see §8). |
| Routing | File routes for shells (`public/*.html`, `public/w/*.html`) + query-string view routing inside `commerce.html` (`?view=…`, dispatched by the `pages` map in `suite.js`) + host routing for portals (admin/affiliate subdomains serve `admin.html`/`affiliate.html` at `/`). No client-side router library; `history`/`pushState` used ad hoc. |
| Styling | Hand-written CSS, 15 files in `public/market-assets/` (764,847 bytes total incl. the two unlinked v2 files), loaded per-shell via `<link>`. CSS custom properties for colour tokens (single source: `market.css` `:root`). No preprocessor. |
| State | No store library. Module-level variables + `localStorage` (prefixed keys via `read()`/`write()` in `suite-data.js`, e.g. language, cart selection, recently viewed, followed stores) + server state fetched per view. JWT in `localStorage` under `nook-token` (`api.js`). |
| API layer | `public/market-assets/api.js` (30,568 B): same-origin `/api/v1/*` (`API_BASE = ""`, proxied by `server.mjs`), `ApiError`, token get/set/clear, refresh, idempotency keys, login/register/password-reset/email-verification/KYC helpers, `nook:auth-required` / `nook:network-change` events. Everything else calls `api(path)` directly from view modules. |
| Auth | Email+password, Google and Facebook OAuth (`/api/v1/auth/google`, `/api/v1/auth/facebook` redirects from `auth.js`), Apple shown as "Coming soon". Existing-email register flow follows Google's logic. Admin is allowlisted-Google + OTP (backend-enforced; not re-verified in this audit). Auth UI: modal (`auth.js` 60,320 B + `auth-modal.css`), not a page. Password recovery: API helpers exist (`requestPasswordReset`/`confirmPasswordReset`); UI lives in the auth modal/account flows. |
| i18n | EN + BN. `store-language.js` (489,331 B — the second-largest JS file) holds the translation dictionary; language persisted in `localStorage` (`nook-market-store-language`), `?lang=bn` in URLs (EN is bare/x-default), `document.documentElement.lang` synced. `t(en, bn)` / `label()` helpers used across view modules. Affiliate portal has its own `affiliate-language.js`. Currency: BDT (৳), formatted via `cash()`/`money()` in `suite-data.js`, BN digits via `bnDigits()`. |
| PWA | `public/sw.js` (22,759 B, CACHE_VERSION `nook-v174`) + `manifest.webmanifest` (theme `#F45116`) + `pwa.js`. Shell precache is deliberately small (~0.43 MB per the in-file comment: home/commerce HTML, `market.css`, `suite.css`, `home-redesign.css`, `api.js`, `auth.js`, `pwa.js`, favicon, manifest, 192 icon); the rest is runtime stale-while-revalidate. `/api/*` is network-only, never cached. Navigations network-first with cached-shell offline fallback. |
| Fonts | Self-hosted variable woff2: **Jakarta** (`market.css` `@font-face`, 27,348 B) and **Bricolage Grotesque** (`suite.css` `@font-face`, 41,344 B), both `font-display: swap`. `home-redesign.css` asks for `"Plus Jakarta Sans"` which is **not** a loaded face name — it falls through to `system-ui` (finding A-09). Bengali relies on system `"Noto Sans Bengali"` (named in `storefront.css` for `html[lang="bn"]`, not self-hosted). `public/fonts/` (DM Sans + Instrument Serif woff2) appears unused by the current shells — unverified, see §10. |
| Icons | Inline SVG via `icons.js` (11,526 B) + per-module inline SVGs (auth social marks, seller/admin/affiliate nav icons). No icon font/library. |
| Images | Seller uploads served from backend via `/uploads/*` proxy; legacy catalogue images in `public/market-assets/products/` (1,188 files, 38 MB — most of `public/`'s 44 MB); home-redesign webp set in `public/market-assets/home-redesign/` (19 files). Product image helper + SVG placeholder fallback in `suite-data.js` (`productImage()`, `nookImgFallback()`). No `srcset`/image variants observed (finding A-05). |
| SEO | `server.mjs` injects per-view title/meta/canonical/OG/hreflang/JSON-LD into shells, generates `sitemap.xml`/`robots.txt` with host-correct origins, slug product URLs with legacy `?view=product&id=` redirect, branded 404. Thin SSR: body content is client-rendered (finding A-06). |

### Where the commerce features live

| Feature | Implementation |
|---|---|
| Homepage / catalogue / search-on-home / coupons centre | `public/index.html` + `market.js` (156,980 B); commerce views on `/` redirect to `commerce.html` (`COMMERCE_VIEWS` set in `market.js`) |
| Commerce shell (all `?view=` pages) | `public/commerce.html` + `suite.js` (872,328 B — largest file in the frontend) |
| Product data / cart / wishlist / orders data layer | `suite-data.js` (47,735 B) over `api.js`; catalogue hydrated from `GET /api/v1/products` — starts empty, no hardcoded products (`data/extra-products.js` / `data/extra-reviews.js` are empty stubs) |
| Product details | `productPage()` in `suite.js`; detail fetch via `catalog.js` |
| Category / department / All Categories | `categoriesPage()`, `departmentPage()` in `suite.js`; taxonomy in `taxonomy.js`; discovery rails in `discovery.js` |
| Search results | `searchPage()` in `suite.js` (commerce) + home catalogue search in `market.js` |
| Cart | `cartPage()` in `suite.js`, store-grouped, server cart via API |
| Checkout | `checkoutPage()` in `suite.js`; address/payment/coins/coupon UI; **no real payment is taken** (stated in the UI itself) |
| Wishlist | Account `saved` tab + shared-wishlist view (`sharedWishlistPage()`) in `suite.js` |
| Customer account | `accountPage()` in `suite.js`, 11 tabs: overview, saved, profile, addresses, payment, notifications, coupons, coins, followed, recent, settings |
| Orders / order detail / confirmation / returns | `orderPage()`, `orderDetailPage()`, `confirmationPage()`, `returnsPolicyPage()` in `suite.js` |
| Seller storefront | `storePage()` in `suite.js` (`?view=store`) |
| Seller Center + registration/KYC | `seller.js` (634,719 B, lazy-imported by `suite.js`), 38 tabs/routes per its own shell comment; `seller-landing.css` |
| Help / protection / contact | `help.js` (153,459 B), `contact.js` (44,601 B, lazy-imported) |
| Affiliate Center | `affiliate.html` + `affiliate.js` and satellite modules (`affiliate-links/money/products/plus/studio/growth/insights/account/guide/qr-lib/track`) |
| Admin Dashboard | `admin.html` + `admin.js` (113,363 B) with lazy modules `admin-catalog/orders/affiliate/seller/finance/marketing/support/affiliate-studio.js`; 9 top-level nav groups |
| Header/footer/chrome | `storefront.js` (213,366 B) + `storefront.css`; home variant in `home-redesign.css` (`body.rd-home`) |

### Asset weight (measured on disk, 2026-12-19)

- CSS: 15 files, 764,847 B raw. Largest: `suite.css` 287,674 B
  (66,790 B gzip), `storefront.css` 118,916 B (35,805 gz),
  `market.css` 102,784 B (27,798 gz), `design-v2-account.css`
  51,723 B (unlinked), `admin.css` 31,045 B, `design-v2.css`
  29,417 B (unlinked), `seller-landing.css` 29,617 B,
  `affiliate.css` 28,216 B, `home-redesign.css` 17,785 B,
  `auth-modal.css` 17,126 B, rest ≤15.5 KB each.
- JS: `public/market-assets/*.js` totals 3,887,304 B raw across
  40 modules. Largest: `suite.js` 872,328 B (256,467 gz),
  `seller.js` 634,719 B, `store-language.js` 489,331 B
  (120,651 gz), `storefront.js` 213,366 B, `market.js` 156,980 B
  (50,664 gz), `help.js` 153,459 B, `admin.js` 113,363 B,
  `admin-affiliate.js` 108,808 B.
- A commerce view therefore pulls roughly: HTML ~11.5 KB gz +
  `market.css`+`suite.css`+`storefront.css`+`home-redesign.css`+
  `auth-modal.css`+`seller-landing.css` ≈ 145 KB gz CSS +
  `suite.js` 256 KB gz + `store-language.js` 121 KB gz +
  `api.js`/`auth.js`/`pwa.js`/etc. First-load JS+CSS is in the
  ~550–650 KB gz range before images (estimate from the gzip sizes
  above; not a measured network waterfall — see §10).

---

## 2. Discovered pages (§46)

**38 HTML shells**: 13 in `public/` + 25 wholesale shells in
`public/w/`. On top of the shells, `commerce.html` routes **32 view
keys** (31 distinct pages; `wholesale-cat`/`wholesale-category` are
the same page) and the portals carry their own tab/section systems.
Counting distinct user-facing surfaces: 13 shells + 31 commerce views
+ 25 wholesale shells + seller tabs (38) + account tabs (11) + admin
groups (9, each with children) + affiliate sections — well over 100
screens, all hand-rolled.

### 2.1 Shells (`public/*.html`)

| Route | File | Purpose | Assets (CSS/JS) |
|---|---|---|---|
| `/` | `index.html` (30,429 B) | Buyer home, catalogue, search, deals, coupons centre | market/suite/storefront/auth-modal/home-redesign CSS; market/api/auth/pwa/shortcuts/affiliate-track JS |
| `/commerce.html?view=…` | `commerce.html` (37,191 B) | Every commerce view below | market/suite/storefront/home-redesign/auth-modal/seller-landing CSS; suite/api/auth/pwa/shortcuts/affiliate-track/affiliate-product-button/seller-affiliate-coupon JS |
| admin subdomain `/` | `admin.html` (1,891 B) | Admin Dashboard shell (404 on main host — verified live) | market/admin CSS; admin + admin-affiliate-studio JS, rest lazy |
| affiliate subdomain `/` | `affiliate.html` (3,960 B) | Affiliate Center shell | market/affiliate/affiliate-auth/affiliate-studio CSS; affiliate/affiliate-plus/affiliate-studio JS, rest lazy |
| `/shop.html` | `shop.html` (5,778 B) | Affiliate shop | market CSS + inline |
| `/affiliate-leaderboard` | `affiliate-leaderboard.html` (22,221 B) | Public leaderboard (extensionless canonical, verified live 200) | inline |
| `/terms.html`, `/privacy.html`, `/seller-terms.html`, `/affiliate-terms.html`, `/shipping.html`, `/accessibility.html` | 8–54 KB each | Legal/info pages, inline `<style>`, own token copies | inline + store-language |
| `/404.html` | `404.html` (11,098 B) | Branded not-found (verified live) | inline |

### 2.2 Commerce views (`commerce.html?view=…`, `pages` map in `suite.js`)

`categories`, `search`, `superdeals`, `wholesale-cat` /
`wholesale-category`, `department`, `product`, `global`, `wholesale`,
`suppliers`, `samples`, `trade`, `store`, `rfq`, `cart`, `checkout`,
`orders`, `order`, `confirmation`, `returns-policy`,
`disputes-reports`, `ipr`, `transparency`, `affiliate` (programme
landing), `account`, `wishlist` (shared), `compare`, `help`,
`protection`, `contact`, `seller` (Seller Center, 38 tabs),
`seller-register` (6-step registration incl. KYC).
Unknown views render an error state with an `h1` (not a soft-404
shell). Short URLs: `/help` → `?view=help`, `/returns-policy` →
`?view=returns-policy`, `/affiliate-programme` → `?view=affiliate`
(301), legacy product URLs → slug URLs (backend-verified only).

### 2.3 Wholesale shells (`public/w/*.html`)

25 static category shells (`wholesale-tech.html`,
`wholesale-fashion` equivalents: accessories, appliances, automotive,
baby, beauty, books, business, crafts, footwear, furniture, gift,
grocery, hair, home, luggage, men, motorcycles, office, pets,
phones, sports, tech, tools, toys, women). Each is its own HTML file
— a change to shared chrome must be repeated or server-injected
across all 25.

### 2.4 Spec §3.3 checklist coverage

Present: homepage, category listing, product listing, product
details, search results, cart, checkout, order confirmation,
wishlist, login/registration/password recovery (modal, not pages),
customer dashboard, profile, address management, order history,
order details, returns/refunds (policy + disputes), seller
storefront, seller dashboard, admin, affiliate, notifications
(account tab), help centre, static info pages, error page.
**Not present as real flows**: payment selection with a real rail
(checkout explicitly takes no real payment; saved methods store
last-4 only), order tracking beyond order-detail status, guest
checkout (undecided product question, not a frontend bug).

---

## 3. Live verification (2026-12-19, curl)

| URL | Result |
|---|---|
| `https://nook.npcautomators.com/` | 200, 31,961 B, ~0.69 s |
| `…/commerce.html` | 200, 43,382 B, ~0.78 s |
| `…/commerce.html?view=cart` | 200, 43,078 B |
| `https://admin-nook.npcautomators.com/` | 200, 3,045 B |
| `https://affiliate-nook.npcautomators.com/` | 200, 5,144 B |
| `https://nook.npcautomators.com/admin.html` | **404** (portal isolation working) |
| `…/sw.js` | 200, `CACHE_VERSION = "nook-v174"` — live matches local |
| `…/health` | 200 `{"status":"ok"}` |
| `…/api/v1/departments` | 200 (taxonomy with per-category `product_count`, mostly 0) |
| `…/api/v1/products?per_page=1` | 200 — catalogue is real and near-empty (1 real product at audit time); no demo data served |
| `…/help` | 302 → `/commerce.html?view=help` |
| `…/affiliate-leaderboard` | 200 |
| `…/robots.txt`, `…/sitemap.xml` | 200, host-correct |
| unknown path | 404 branded page |
| `/` response headers | CSP (`default-src 'self'`, inline script/style allowed), HSTS, `nosniff`, `SAMEORIGIN` framing, `Cache-Control: no-cache` on HTML, versioned asset URLs (`/market-assets/nook-v174/…`) in served HTML |

Not verified live: authenticated flows (no credentials used),
checkout/order placement, seller/admin/affiliate interiors, console
errors, visual rendering at any viewport (no browser in this audit —
see §10). Nothing below claims otherwise.

---

## 4. Design-system state today

- **Tokens**: colour tokens are centralised in `market.css` `:root`
  (`--red: #F45116`, `--red-text: #C2410C` for AA small text,
  `--ink: #19191F`, `--muted: #66666F`, `--faint: #92929A`,
  `--line: #EAEAEA`, `--tile: #F8F8F9`, greens/creams, `--error*`,
  `--scrim`). `suite.css`/`storefront.css` keep only their own
  layout/z-index tokens (`--gutter: clamp(12px, 2vw, 28px)`,
  `--z-*` layer scale) and consume market's colours — a real,
  documented single-source arrangement. But there is **no spacing,
  radius, shadow, or type scale token set**: 192 distinct 6-digit hex
  values across the CSS, `#F45116` alone hardcoded 106 times outside
  its token definition, radius values scattered (999px ×144,
  10px ×104, 8px ×80, 12px ×59, 6px ×38, 9px, 4px, 16px, 5px,
  14px…), and legal/`/w/` shells each carry their own inline token
  copies (`--ink: #191919` there vs `#19191F` in market.css).
- **Breakpoints**: no shared scale. 43 distinct `max-width`
  breakpoint values in use; the most common are 760px (×32), 650px (×26), 900px (×16),
  560px (×11), 768px (×13 incl. min-width), 1024px (×17), 480px,
  850px, 640px, 767px, 1150px, 360px, 1100px, 1279px, 1023px…
  Neighbouring values (760/767/768, 1023/1024, 479/480) mean
  components switch at slightly different widths.
- **Type**: Jakarta for UI, Bricolage for suite headings
  (`.suite-main h1` clamp 28–49px, tight `-0.042em` tracking).
  Home-redesign headings use the unloaded "Plus Jakarta Sans" name.
  No documented type scale; sizes are per-component.
- **Chrome inconsistency**: three header/footer generations coexist
  — home-redesign (`body.rd-home`, peach, full-width, approved
  2026-12-18), storefront header (`storefront.js/css`, commerce
  views), and portal shells (seller dark sidebar, admin charcoal
  sidebar, affiliate dark sidebar). The 2026-12-18 redesign reached
  all commerce views (SW v172→v174) but seller/admin/affiliate/legal
  were not part of it.
- **Scrollbars**: globally hidden by user order
  (`* { scrollbar-width: none !important }` in `market.css`) —
  standing decision, recorded here because it affects table/rail
  affordance; do not "fix" without Mahin's say-so.
- **Motion**: `prefers-reduced-motion` handled (×35 media queries).
  No `prefers-color-scheme` dark mode in storefront CSS (affiliate
  has a `nook-affiliate-dark` localStorage flag; scope unverified).

---

## 5. Issue register (§3.5 format)

Severity: P0 critical functionality failure · P1 major
usability/responsive failure · P2 visual inconsistency · P3 polish.
Only issues actually observed in the repository or live responses are
listed; unverified concerns are in §10, not here. Viewport =
"all" where the cause is structural, not viewport-specific.

| ID | Route | Component/File | Issue | Viewport | Severity | Proposed Fix | Status |
|----|-------|----------------|-------|----------|----------|--------------|--------|
| A-01 | all commerce | `suite.js` (872 KB), `store-language.js` (489 KB) | Monolith view modules: every commerce view ships the code for all 31 views + the full BN dictionary; ~380 KB gz JS before first paint of any commerce page | all, worst mobile | P1 | Phase 4–6: split per-view modules behind dynamic `import()` (seller/contact already lazy — follow that pattern); split dictionary by area or load BN only when selected | Open |
| A-02 | all | `public/market-assets/*.css` | No spacing/radius/shadow/type tokens; 192 distinct hex values, brand orange hardcoded 106×, radius scale ad hoc | all | P2 | Phase 1 token layer (design-v2.css draft exists, unlinked); migrate component-by-component, no big-bang rewrite | Open |
| A-03 | all | all CSS | 43 distinct max-width breakpoints incl. near-duplicates (760/761/767/768, 1023/1024/1025, 479/480, 359/360/362); components switch at different widths | 360–1280 | P1 | Phase 1: agree one breakpoint scale, migrate files one at a time with visual checks at 320/360/390/430/768/1024/1280/1440/1920 | Open |
| A-04 | `/`, commerce | `market.css`+`suite.css`+`storefront.css`+`home-redesign.css`+`auth-modal.css` (+`seller-landing.css`) | 5–6 render-blocking stylesheets (~145 KB gz) on every storefront page, incl. seller-landing CSS on all commerce views | all | P1 | Consolidate shared layer; load seller/auth CSS only where used; keep SW precache list in sync | Open |
| A-05 | product/category/home | `suite-data.js` `productImage()`, `public/market-assets/products/` (38 MB, 1,188 files) | No responsive image variants/`srcset`; single-size images for card and PDP; legacy product image dir dominates repo weight | all | P1 | Image pipeline (variants + sizes) — needs backend/upload decision; audit-side: reserve aspect-ratio boxes everywhere to kill CLS | Open |
| A-06 | all indexable | `server.mjs` meta injection | SEO is meta-only: body content client-rendered, crawlers/social scrapers see shells; product/category content not in HTML | n/a | P1 | Deepen server injection for product/category/store (title/meta/JSON-LD already there); full SSR is an architecture decision for Mahin, not assumed | Open |
| A-07 | legal + `/w/` (31 shells) | `public/terms.html` etc., `public/w/*.html` | Inline `<style>` + duplicated token copies per shell (`--ink #191919` vs `#19191F`); chrome change = 31 edits | all | P2 | Extract one legal/wholesale stylesheet on shared tokens; generate shells from one template at build/deploy time | Open |
| A-08 | seller/admin/affiliate vs storefront | `seller.js`, `admin.css`, `affiliate.css` vs `home-redesign.css` | Three chrome generations; portals predate the 2026-12-18 redesign and don't share its header/type/radius language | all | P2 | Phase 7: related-but-task-oriented portal system on the same tokens (spec §3.3), not storefront promo layout | Open |
| A-09 | `/`, commerce (rd-home) | `home-redesign.css` | `font-family: "Plus Jakarta Sans"` names a face that is never loaded; falls back to system-ui, so home type ≠ commerce type (Jakarta) | all | P2 | Use loaded `Jakarta` name (or rename the @font-face); verify BN fallback stack | Open |
| A-10 | all | `market.css` `:root` | Brand orange `#F45116` on white ≈3.5:1 — fails WCAG AA for normal text; mitigated by `--red-text #C2410C` for small text, but orange buttons/badges with white text remain below AA | all | P2 | Keep `#F45116` as accent/large graphics; AA-darkened orange for CTA/small text (design-v2 draft proposes `#D9380B`); needs Mahin's brand call | Open |
| A-11 | checkout, account/payment | `suite.js` checkoutPage | No real payment rail: UI honestly states "No real payment is taken", saved methods are last-4 only. Frontend-complete, commercially blocked | all | P1 | Product decision (gateway/COD model) before any redesign of payment step; do not fake a payment UI | Open — blocked on decision |
| A-12 | home/commerce deal sections | `index.html`, `market.js`, `suite.js` | Catalogue has ~1 real product; SuperDeals/Choice/deal rails render mostly honest empty states. Correct per no-fake-data rule, but home looks empty until sellers list | all | P2 | Design empty/sparse states as first-class (Phase 4); never backfill with demo products | Open |
| A-13 | all | `public/sw.js` + every shell change | Cache correctness depends on a manual `CACHE_VERSION` bump on every shell/JS change; history shows missed bumps shipped invisible fixes (documented in sw.js comments) | all | P2 | Automate version stamping in deploy; until then the bump rule is mandatory and checked before any "live" claim | Open |
| A-14 | affiliate, orders, seller landing | `affiliate.css` 1440px, `suite.css` `.ord-layout` 1320px, `seller-landing.css` 1440px | Pre-override width caps conflict with the confirmed full-width layout (see override box) | ≥1320 | P2 | Remove caps, use gutter padding like storefront; visual-check ultra-wide | Open |
| A-15 | all | `package.json` | No lint, no type-check, no frontend unit/e2e tests; `npm run check` is syntax-only. CI frontend job runs the same check | n/a | P2 | Phase 8: add lint + smoke/e2e for critical flows (auth, cart, checkout) without adding a build step | Open |
| A-16 | auth | `api.js`, `auth.js` | JWT in `localStorage` (XSS-exfiltratable); httpOnly-cookie move is a known undecided item. CSP allows inline script/style, weakening the mitigation | all | P1 | Decision + backend work; frontend audit flags it, redesign must not entrench token handling further | Open — blocked on decision |
| A-17 | all | CSS `!important` (84 occurrences; suite 17 lines, home-redesign 14, market 12, storefront 12, design-v2 draft 10) | Override layering between stylesheet generations; each new sheet fights the previous ones | all | P3 | Token/component consolidation (A-02/A-04) should retire most; scrollbar/focus exceptions stay | Open |
| A-18 | `/w/*`, legal | 31 shells | `html.bn-pending body { visibility: hidden }` pattern + per-shell language scripts: BN first paint depends on inline script correctness in every shell | all | P3 | Shared shell script (store-language already centralises part); measure BN CLS | Open |
| A-19 | commerce | `commerce.html` inline `<style>` shell reserves | Header-height reserve hacks (`hdr-simple` overrides in suite.css) exist because shell and real header disagree; fragile CLS surface | 360–1280 | P3 | Phase 3 header work: make shell reserve match final header by construction, delete overrides | Open |
| A-20 | repo | working tree | No `.git` in this tree and no lockfile: audit could not verify commit state, and home-redesign webp assets are live-only (not in git per project records) — a fresh deploy from git alone would miss them | n/a | P1 | Get binary assets into version control or a documented deploy bundle; verify before any Phase 1 deploy | Open |

No P0 found: live portals return 200, API health OK, admin shell
correctly isolated, catalogue serves real (near-empty) data, unknown
routes 404 properly. That is a statement about what was checked
(§3), not a guarantee about authenticated interiors.

---

## 6. What is already good (preserve, spec §02)

- Real-data honesty: catalogue/store registries start empty and
  hydrate from the API; demo stubs are empty; SW never caches API
  JSON; checkout states no real payment is taken. Redesign must not
  introduce fake products/reviews/discounts/countdowns (spec rules
  11–12).
- Colour tokens centralised with an AA-aware text variant; z-index
  layer scale documented in `storefront.css`.
- Lazy loading exists where it matters most (seller 635 KB and
  contact are dynamic imports; admin/affiliate modules lazy).
- SW precache trimmed to a critical shell; versioned asset URLs
  defeat stale CDN copies; offline fallback is honest.
- i18n is real (EN/BN everywhere incl. portals, BN digits, `lang`
  sync, hreflang), currency/region settings are BD-correct.
- Accessibility groundwork: skip links, aria labelling work visible
  in code history, reduced-motion support, focus handling in auth
  modal. (Not independently audited with AT — §10.)
- Security headers/CSP/HSTS live; portal host isolation verified.

---

## 7. Phase mapping (spec §45, with override applied)

- Phase 0 (this doc): done as far as static + live-curl inspection
  goes; baseline screenshots **not** captured (no browser tooling in
  this audit) — capture at the §3.4 viewports before Phase 1 changes
  anything, into `docs/screenshots/before/`.
- Phase 1: tokens/breakpoints/type on a **full-width** container
  model (gutters, no 1280 cap). Start from the unlinked
  `design-v2.css` draft after reviewing it against A-02/A-03/A-09/
  A-10/A-14.
- Phase 2: shared components; retire `!important` layering (A-17).
- Phase 3: one header/footer system across home + commerce (A-08,
  A-19); portals get the related task-oriented variant in Phase 7.
- Phase 4: discovery/home with first-class sparse-catalogue states
  (A-12); image aspect boxes (A-05).
- Phase 5: listing/search/PDP/cart/checkout; payment step waits on
  the rail decision (A-11).
- Phase 6: auth/account/orders; token-storage decision (A-16)
  should land before or with this phase.
- Phase 7: seller/admin/affiliate on shared tokens, full-width
  (A-08, A-14).
- Phase 8: responsive/visual/a11y/perf verification + lint/e2e
  (A-15). Every deploy bumps `CACHE_VERSION` (A-13) until automated.
- Phase 9: update this register's statuses; write DESIGN_SYSTEM.md,
  FRONTEND_CHANGELOG.md, FRONTEND_TEST_REPORT.md (§46) — none of
  those exist yet.

---

## 8. Tests / lint / type-check (actual state)

- `npm run check` — **ran 2026-12-19, exit 0**. It is
  `node --check` syntax validation over `server.mjs`, `sw.js`, and
  ~40 frontend modules. It does not execute code, render pages, or
  test behaviour. Note it does not cover every module (e.g.
  `affiliate-account.js`, `affiliate-guide.js`, `affiliate-money.js`,
  `affiliate-qr-lib.js`, `affiliate-track.js` are absent from the
  list).
- `npm test` = `npm run check`. No unit/e2e/visual tests in the
  frontend tree; `scripts/` holds smoke/demo/backup shell+node
  scripts that refuse live ports/DB by default.
- No lint config, no formatter config, no TypeScript. CI
  (`.github/workflows/ci.yml`) frontend job = `npm run check` on
  Node 20; backend job = fmt/clippy/test/build (backend CI state not
  re-verified here).
- Local app start: **not run** in this audit (live site verified
  instead; starting the stack would touch the live runtime/DB
  neighbourhood, which was out of bounds).

---

## 9. Partial Design v2 files (state on disk)

- `public/market-assets/design-v2.css` (29,417 B, 2026-12-19 14:26)
  and `public/market-assets/design-v2-account.css` (51,723 B,
  14:25) exist but are **not linked from any HTML shell, not in
  `sw.js` SHELL_FILES, and not imported by any JS** (grep-verified).
  They have zero effect on the live site (SW v174).
- Their headers already encode the full-width override, the
  `#F45116` accent / AA-darkened CTA split, and the no-global-
  `overflow-x: hidden` rule. Treat them as Phase 1–2 drafts to
  review, not as shipped design system. Before linking either:
  review against §5 findings, add to SW precache/runtime policy,
  and bump `CACHE_VERSION`.

---

## 10. Unverified / limitations (honest gaps)

- **No browser, no screenshots**: §3.4 visual audit (9 viewports ×
  every page) was not performed; layout/overflow/contrast findings
  above are from code and measured values, not rendered pixels.
  Console errors, hydration-style warnings (n/a — no framework),
  layout shift, and broken interactions are **unverified**.
- **Authenticated interiors unverified**: buyer account, cart with
  items, checkout submission, Seller Center tabs, admin and
  affiliate interiors were read as code, not exercised live.
- **Performance**: asset sizes measured on disk (raw + gzip);
  no Lighthouse/waterfall/Core Web Vitals measurement taken.
- **Accessibility**: no AT or automated a11y run; contrast ratios
  quoted from in-code comments (`#F45116` ≈3.5:1, `--red-text`
  5.18:1) plus the override draft, not re-measured.
- **`public/fonts/`** DM Sans/Instrument Serif: no reference found
  in shells/CSS grepped; may be referenced from JS-injected styles
  or dead weight — unverified either way.
- **Git state**: this tree has no `.git`; commit/branch/push state
  and whether `design-v2*.css` or home-redesign webp assets are in
  the remote repo could not be verified from here (A-20).
- Backend (Rust) internals, DB, and secrets were not inspected, per
  task rules. API contract claims rest on `api.js` + the live
  read-only probes in §3.
- Product count ("~1 real product") rests on one
  `GET /api/v1/products?per_page=1` probe + department counts; the
  full catalogue was not enumerated.

---

## 11. Fix status summary

All findings A-01…A-20: **Open**, none fixed by this document.
A-11 and A-16 are blocked on product/architecture decisions
(payment rail; token storage). A-20 should be resolved before the
first Design v2 deploy. Next step per spec §45: baseline screenshots,
then Phase 1 — full-width, per the override at the top of this file.
