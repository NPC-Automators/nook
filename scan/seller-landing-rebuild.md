# Sell on Nook — Seller Center landing rebuild (2026-12-05)

Order: user voice call 2026-12-05 ~21:31 Dhaka — rebuild the Sell on Nook
page following `~/workspace/user/files/instruction_1_w61p.md` + reference
screenshot `~/workspace/user/files/IMG_20261205_213028_738_0_e1hn.jpg`
exactly as-is. Frontend only; no backend changes; no git push.

## What changed

### Files (all local only, NOT pushed)
- `public/market-assets/seller.js` — logged-out `sellerPage()` branch
  replaced with the new 12-section landing (`seller-landing slr`):
  hero (peach gradient + inline-SVG storefront illustration: orange/white
  awning, "nook." sign, shopping bag, growth chart + rising arrow), two
  selectable store-type cards, 6-step timeline, 4 benefit articles,
  Start Selling Now banner (distinct SVG), success-stories EMPTY state
  (no fabricated sellers/testimonials/stats), Shoppers Are Waiting strip.
  App banner / trending / footer / legal nav live in the shared
  `commerce.html` footer (same page, same order).
  - Module state `let landingStoreType = "Nook Direct Store"` + actions
    `seller-landing-type` (select one card, write draft immediately) and
    `seller-landing-register` (write draft storeType, navigate to the
    real register flow). Existing `seller-sign-in` / `seller-demo-login`
    actions reused unchanged.
  - NOTE: a sibling worker on the same task also edited this file in
    parallel (see "Coordination" below): the `savedLandingType` draft-sync
    on render (~line 1152) and the register-steps diagram comment are
    theirs, not mine. Compatible — it syncs the landing pick from the
    draft on every render so a returning visitor's saved choice wins.
- `public/market-assets/seller-landing.css` — appended the full SLR design
  system, all rules scoped to `.seller-landing.slr` (+ `.footer-app-phone`):
  exact spec tokens (#F45116 / #FF641F / #E8490B / #FFF1E9 / #FFE3D4 /
  #FFF7F2 / #19191F / #66666F / #92929A / #EAEAEA / #F8F8F9 / #202124 /
  #7046E8), hero gradient `linear-gradient(105deg,#FFF1E9 0%,#FFE9DF 55%,
  #FFD8C6 100%)`, buttons `linear-gradient(135deg,#FF641F,#F45116)`,
  radius 10–14px cards / 24–30px buttons, 1440px max-width, 28px
  H1 34px, section H2 22px. Font: Jakarta (self-hosted Plus Jakarta
  Sans — the spec's listed Inter alternative; Inter is not bundled).
  Responsive: hero stacks, type cards stack, timeline horizontal (6-col)
  → 3-col ≤1023px → vertical with connector line ≤767px, benefits
  4 → 2 → 1 col, banners stack, app-phone icon hidden ≤767px.
- `public/market-assets/store-language.js` — 14 new BN entries for the
  landing strings (timeline steps/descs, empty-state line, "Register —
  Open a Store", "No live payments are collected.", "Report: IP
  infringement").
- `public/commerce.html` (shared footer) — trending terms now exactly
  headphones, watch, lipstick, backpack, perfume, laptop-sleeve, scar;
  legal row "Report: IP infringement" (was "Report IPR infringement"),
  removed the extra "Seller Center" legal link (not in the spec list),
  "No live payments are collected." (was singular "payment is"),
  phone SVG added to the app-promo banner.
- `public/sw.js` — CACHE_VERSION `nook-v34` → **`nook-v35`** (bumped by
  the sibling worker at 15:41 UTC — AFTER the last edit to every shell
  file, see mtimes below, so v35 covers all of this rebuild).
  SHELL_FILES already contains seller.js, seller-landing.css,
  store-language.js, commerce.html.

### Mtimes (UTC 2026-12-05, proves v35 covers everything)
- seller-landing.css 15:35:13 · commerce.html 15:35:23 ·
  store-language.js 15:36:43 · seller.js 15:37:02 · sw.js 15:41:21

### Spec compliance notes
- Header: the shared sticky header + second nav row are reused as-is
  (logo, Deliver to Dhaka, search, Download Nook App, Ship to BD-BDT,
  Sign in/Register, wishlist, Returns & Orders, cart badge; All
  Categories, SuperDeals, Nook Business, Automotive, Appliances,
  Women's/Men's Clothing, Toys & Games, Beauty & Health, More,
  Sell on Nook). ONE header only — the reference screenshot's repeated
  header is a scroll-composite artifact, not implemented.
- No emoji icons anywhere on the landing — inline SVG only.
- No stock photos — both illustrations are hand-built inline SVG.
- No fabricated sellers/testimonials/stats/photos in Success Stories.
- App badges say "coming soon" only — no claim apps exist.
- Footer links use existing valid destinations only.
- Demo seller button uses the real `seller-demo-login` flow
  (demo-seller@nook.demo). No fake transactions anywhere.

## Verification (real browser, Playwright chromium headless_shell-1148)

Scripts: `scan/render-diag/slr-verify.mjs` (sections/order/overflow/
interactions/screenshots), `scan/render-diag/slr-carry.mjs`
(carry-forward to registration step 2), `scan/render-diag/slr-sw-check.mjs`
(persistent profile, v35 cache). `npm run check` exit 0 (after all edits).

| Check | 1280 EN | 390 EN | 1280 BN | 390 BN |
|---|---|---|---|---|
| All 12 sections present, in order | ✓ | ✓ | ✓ | ✓ |
| Horizontal overflow | none | none | none | none |
| Page errors / console errors | 0 | 0 | 0 | 0 |
| Demo seller login → Seller Center | ✓ | ✓ | ✓ | ✓ |
| Sign In → login modal opens | ✓ | ✓ | ✓ | ✓ |

- Store-type select: clicking Marketplace Store sets exactly one
  selected card (orange border + light bg + filled radio) and writes
  `nook-market-seller-register-draft = {"storeType":"Marketplace Store"}`
  immediately.
- Carry-forward PROVEN end-to-end (`slr-carry.mjs`): Marketplace picked
  → Register CTA → step 1 filled with throwaway data (test profile only,
  local draft only, nothing submitted) → Continue → step 2 URL
  `?view=seller-register&step=2`, **Marketplace Store radio checked**,
  Direct unchecked, no form error. Screenshot
  `scan/render-diag/slr-en-1280-step2.png`.
- SW: persistent profile — controller active, cache
  `nook-shell-nook-v35`, new hero renders from the v35 cache,
  `sw.js` serves `nook-v35`.
- BN paragraph under the timeline: scrollWidth == clientWidth (1229),
  not clipped; sentence ends complete ("…Marketplace Store।").
  BN H1: "Nook বিক্রেতা কেন্দ্রে স্বাগতম".

### Screenshots (scan/render-diag/, slr- prefix)
- `slr-en-1280-full.png` — full page EN 1280 (viewed: all 12 sections,
  no clip/overlap; hero, type cards, timeline, benefits, banners,
  empty state, app banner, trending, footer, legal all correct)
- `slr-en-390-full.png` — full page EN 390 (viewed: stacks cleanly,
  vertical timeline with connector, no overflow)
- `slr-bn-1280-full.png` — full page BN 1280 (viewed: fully Bengali
  landing incl. timeline/benefits/footer; no clip)
- `slr-bn-390-full.png` — full page BN 390
- `slr-en-1280-top.png`, `slr-en-390-top.png`, `slr-bn-1280-top.png`,
  `slr-bn-390-top.png` — above-the-fold shots
- `slr-en-1280-demo.png` — Seller Center after demo login
- `slr-en-1280-step2.png` — registration step 2, Marketplace checked
- `slr-before-1280-en.png`, `slr-before-390-en.png`,
  `slr-before-1280-bn.png`, `slr-before-390-bn.png` — BEFORE shots
  (by the sibling worker, `slr-shoot.mjs`)

## Still broken / deliberately not done
- NOTHING pushed to git (per task: local only; 87 Loop 25–30 files
  remain queued in `~/workspace/nook-loop3-pending-push.json`,
  untouched). The repo still serves SW v28 — the user sees v35 only
  via the live tunnel until a push happens.
- The sibling worker's `slr-shoot.mjs` uses a `?lang=bn` query param
  that the site does not read (language lives in localStorage key
  `nook-market-store-language`); their before-shots may therefore be
  EN even when labelled BN. My BN verification used the localStorage
  key and is confirmed Bengali.
- Footer "Pay with" line wraps to 3 lines at 390px ("Cash on delivery ·
  Card (demo) · Mobile wallet (demo)") — readable, cosmetic only.
- Success-stories empty state is a tall mostly-white box by design
  (empty state, per spec — nothing fabricated to fill it).
- Live tunnel is flaky from this VM (one curl 200, then 000s, then 200
  again); local :3000 is solid (200). The live URL below is the current
  one from `.live-url` — it rotates ~hourly; re-read `.live-url`
  before sharing.

## Coordination
- A sibling worker (same parent task, separate session) worked this
  rebuild in parallel: created `slr-shoot.mjs` + before-screenshots,
  added the `savedLandingType` draft-sync + steps-diagram comment in
  seller.js, and bumped sw.js to v35. Their edits are compatible with
  mine; no file was clobbered (verified by mtime order + final
  `npm run check` + full re-verification after their bump). If they
  edit shell files again after 15:41 UTC without a further bump, the
  user's browser could go stale — a v36 bump would be needed then.

## URLs
- Local: http://127.0.0.1:3000/commerce.html?view=seller
- Live (current, rotates ~hourly — re-read `~/workspace/nook/.live-url`):
  https://ifsdz-2606-54c1-1-9ba--62-103.run.pinggy-free.link/commerce.html?view=seller
  (verified 200 via tunnel once; tunnel flaky from this VM)
- NOTE: the user must hard-reload / first-visit after v35 so his Brave
  picks up the new worker; his browser is the proof standard.
