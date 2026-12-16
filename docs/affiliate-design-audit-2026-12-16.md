# Affiliate section design audit, 2026-12-16 (before-fix baseline)

Scope and method: code inspection only (`public/affiliate.html`,
`public/market-assets/affiliate*.js/css`, `market.css`, `public/sw.js`).
No live page was opened and no logged-in dashboard was tested, so
scores judge what the code guarantees, not measured user behaviour.
This is the baseline before the next round of design fixes; re-score
after fixes using the same categories.

Version note: this repo is at v166 on main (`CACHE_VERSION =
"nook-v166"` in `public/sw.js`, affiliate SEO/UI + studio pass).
Live was still serving v162 at audit time, pending Mahin's server
deploy. So real users do not see everything scored here yet; several
strengths below (44px targets, 16px inputs, dark-mode contrast,
bottom-nav labels) are v163-v166 work that only counts once deployed.

## Scores

| Category | Score /100 | One-line reason |
|----------|-----------:|-----------------|
| Clarity | 78 | Grouped nav, per-section descriptions, EN/BN, guide; but 11 sections with overlapping money concepts |
| Mobile | 80 | Bottom nav, drawer, safe-area, 44px/16px overrides; tables still scroll sideways, topbar crowds |
| Accessibility | 72 | Focus-visible, reduced-motion, labels, ARIA in shell; faint-text contrast and 10-12px text fail |
| Consistency | 70 | Shared tokens exist, but 6 CSS files, per-module token aliases, hard-coded hex, many breakpoints |
| Speed | 68 | Lazy section modules, gzip, immutable versioned assets; ~300 KB uncompressed initial payload, no minification |
| Trust | 74 | Demo values labelled, KYC/payout masked, states explained; commission/minimum/payout still undecided |
| **Overall** | **74** | Mean of the six. Solid structure, held back by payload, token drift and undecided money rules |

## Evidence per category

### Clarity 78

Existing: 11 sections grouped Earn / Promote / Grow / Account with a
one-line description each (`SECTIONS` in `affiliate.js`); every string
through `t(en, bn)` so the whole dashboard is bilingual; a dedicated
Guide section; approval/KYC lock states explained in banners ("KYC
verification is under review. Commission and withdrawal unlock once
KYC is approved"); empty states and retry states in most modules.
Partial: money is split across Earnings, Payments, Orders and
Analytics, so "where is my money and why" needs up to four screens;
jargon (KPI, conversion, API tokens, attribution) appears without
plain-language explanation next to it.
Missing: a single "next action" for a new affiliate on Overview
(approval pending? KYC? first link?) ranked above stats; inline
explanation of pending vs approved commission timing where the
numbers are shown.

### Mobile 80

Existing: 5-item bottom nav (Overview, Products, Links, Payments,
Account) with safe-area padding and non-ellipsised EN/BN labels at
or below 820px; drawer sidebar with scrim; `viewport-fit=cover`;
studio CSS forces `min-height:44px` on buttons/nav and 16px input
font (stops iOS focus zoom); breakpoints down to 340px; content
bottom padding so the bottom nav never covers actions.
Partial: data tables use `.af-table-wrap { overflow-x: auto }`, so
My Links/Earnings on a phone still mean sideways scrolling (sticky
action column helps); topbar must fit search + language + bell +
profile and wraps; bottom-nav labels are 10px.
Missing: card layout for the main tables on small screens; the other
6 sections are reachable only through the drawer, with no hint they
exist from the bottom nav.

### Accessibility 72

Existing: global `:focus-visible` outline and no `outline:none`
anywhere in affiliate CSS; `prefers-reduced-motion` handled in every
affiliate stylesheet; labelled forms (67 `aria-` attributes in the
shell alone, 35 in links); tablist with arrow-key support on the auth
gate; chart has `role="img"` + text summary; `aria-current` on nav;
toast is announced; dark mode tokens (muted on dark measures 8.24:1).
Partial: `--faint #92929A` on white is 3.09:1, below the 4.5:1 needed
for normal text, and brand `--red #F45116` on white is 3.48:1 (fine
for large/bold and graphics, not body text; `--red-text #C2410C` at
5.18:1 is the correct text colour and is used for buttons);
guide/growth modules have almost no ARIA (0-1 attributes) versus the
shell; product thumbnails use `alt=""` (defensible as decorative
next to a product name, but inconsistent: products module uses real
alt text).
Missing: skip-to-content link; minimum text size (10px bottom-nav,
11-12px badges/table headers are common; most body text is 13-13.5px);
the signed-out gate heading relies on a static sr-only `h1` shim in
`affiliate.html` with a MutationObserver, fragile by its own comment.

### Consistency 70

Existing: one token source (`market.css` palette + Jakarta font),
shared components in `affiliate.css` (`.af-card/.af-btn/.af-table/
.af-badge/.af-empty`), dark mode via token overrides.
Partial: six affiliate CSS files; links and money modules re-alias
tokens (`--afl-*`, `--affm-*`) with hard-coded fallback hex repeated
per file; class prefixes drift (`af-`, `afa-`, `afl-`, `affm-`,
`affp-`); studio CSS is an override layer that redefines `.af-empty`
and globally forces button height, so final appearance depends on
load order; font sizes span 10px to 34px in half-pixel steps;
breakpoints at 340/362/368/420/480/520/560/640/650/700/760/820/900/
1010/1024/1100/1150/1210px across the affiliate + market CSS.
Missing: a written token/component rule (which red for text vs
graphics, one radius scale, one type scale) that new modules must
follow; that is why each new section re-decides these.

### Speed 68

Existing: section modules load lazily on first open
(`import()` in `affiliate.js`); QR library and section CSS lazy-load
with My Links; images `loading="lazy"`; server gzips text assets
with a bounded cache; versioned asset URLs are immutable-cached for
a year; service worker stale-while-revalidate shell, API network-only.
Partial: first load still pulls about 300 KB uncompressed
(`market.css` 102 KB for the whole storefront, `affiliate.js` 77 KB,
`affiliate-studio.js` 44 KB and `affiliate-plus.js` 14 KB eagerly
deferred even if never opened, plus auth/studio CSS and `api.js`);
roughly 85 KB gzipped before fonts and API calls. No minification,
so parse cost on low-end Android is the real price, not just bytes.
Missing: splitting `market.css` so the dashboard does not download
storefront styles; deferring studio/plus until their UI is needed;
a payload budget checked in `npm run check`.

### Trust 74

Existing: demo values are labelled Demo in the UI (minimum
withdrawal, payout method, commission tiers, champion bonus);
"no minimum withdrawal amount is set yet" is stated plainly instead
of inventing a number; payout methods and KYC shown masked
(label + last4); withdrawal blocked states explain why (zero
balance, pending request exists); affiliate terms page, help centre
and support route exist; audit logging behind money actions.
Partial: the same screens mix real balances with demo rates, so an
affiliate must read carefully to know what is real; no "last
updated" freshness signal on earnings numbers.
Missing: the trust ceiling is not design, it is undecided business
rules: real commission %, minimum withdrawal and payout rail are
still CEO/Mahin decisions (see `docs/affiliate-prelaunch-checklist.md`).
Until those are set, no design change can make the money screens
fully trustworthy. Backup/restore proof is the other half; see
`docs/backup-restore.md`.

## Existing / partial / missing, summary

- Existing: bilingual grouped dashboard, bottom nav + drawer, lazy
  modules, focus/reduced-motion support, demo labelling, masked
  money/KYC data, empty/retry states, guide, dark mode.
- Partial: table behaviour on mobile, faint/red text contrast,
  token discipline across modules, initial payload, money split
  across four sections, ARIA depth outside the shell.
- Missing: skip link, card tables, next-action onboarding block,
  payload budget, written design-token rules, decided commission/
  minimum/payout values, deployed v166 on live.

## Ranked fixes (benefit / downside / example)

1. **Deploy v163-v166 to live, then verify on a real phone.**
   Benefit: users get the 44px/16px/dark/contrast work already built;
   every other fix is invisible until then. Downside: needs Mahin's
   server deploy and a pre-deploy DB backup. Example: bottom-nav
   Bangla labels and earnings-first Overview exist in code today but
   a live affiliate on v162 never sees them.
2. **Fix text contrast and minimum size.** Use `--red-text` for all
   red text, darken or retire `--faint` for body text, floor UI text
   at 12px (bottom nav included). Benefit: passes WCAG AA for normal
   text; older/low-vision affiliates can read status labels.
   Downside: slightly less "light" look; needs a visual pass in both
   light and dark. Example: a 11.5px faint "Pending" badge at 3.09:1
   becomes readable at 12px+ and 4.5:1+.
3. **Cut initial payload.** Split dashboard CSS out of `market.css`
   or lazy-load studio/plus; add minification or at least a size
   budget to `npm run check`. Benefit: faster first paint on cheap
   Android + mobile data, the likely affiliate device. Downside:
   build-step or CSS-splitting work with cache-version care.
   Example: an affiliate opening Overview on 3G currently downloads
   storefront styles and studio code they may never open.
4. **One money story.** Add an Overview "money summary" strip
   (available / pending / next payout rule) linking into Earnings
   and Payments, with pending-vs-approved explained in one line.
   Benefit: answers "where is my money" in one screen. Downside:
   must stay honest while rates are Demo; label it as such.
   Example: instead of checking Earnings, then Payments, then
   Orders to learn why ৳0 is withdrawable, the reason is on Overview.
5. **Card layout for My Links/Earnings tables under 560px.**
   Benefit: no sideways scrolling for the two most-used lists.
   Downside: more CSS per table; keep the desktop table untouched.
   Example: each link becomes a card with clicks/orders/earnings and
   a full-width Copy button.
6. **Token and type rules, then delete aliases.** One short doc:
   colours by role, type scale, radius, breakpoints (keep 560/820/
   1100); migrate `--afl-*`/`--affm-*` to shared tokens file by file.
   Benefit: new sections stop re-deciding design; consistency score
   rises without a redesign. Downside: touches many files, visual
   regression risk, needs before/after screenshots. Example: the
   next module copies `.af-card` instead of inventing `--affx-*`.
7. **Accessibility sweep of guide/growth + skip link + gate `h1`.**
   Benefit: closes the gap between shell and inner modules.
   Downside: small, fiddly; needs keyboard testing. Example: a
   keyboard user tabs past 11 nav links on every section change
   today; a skip link removes that.
8. **Decide and publish the money rules** (commission %, minimum
   withdrawal, payout method/schedule), then remove Demo labels.
   Benefit: the single biggest trust jump available. Downside: a
   business decision with real cost, CEO/Mahin only; design cannot
   substitute. Example: "Demo minimum withdrawal: ৳500" becoming a
   real, honoured number is worth more than any visual polish.

## Re-audit rule

After fixes land **and are deployed live**, re-score the same six
categories from code plus one logged-in mobile walkthrough, and
record the delta against this baseline. A fix that is merged but not
deployed does not change the score.
