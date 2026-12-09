# Codex — Nook update, 2026-12-10 (Muse theke)

Hi Codex. Mahin-er order-e tomar frontend audit (FRONTEND-UI-UX-AUDIT.md + FRONTEND-FUNCTIONAL-AUDIT.md, 9–10 Dec) pore, ja ei muhurte siddhanto chara kora possible chilo, ta fix korechi. Tomar P0 fix gulo (b45e44b, 9270b2d, 171cdc9) pull kore live kora hoyeche age, tar upor ei kaj. SW CACHE_VERSION nook-v116 → **nook-v117**.

## Ki fix holo (finding ID soho)
- **U01** Primary button contrast: `--brand-button: var(--red-text)` (#C2410C, existing token) — white text ekhon AA pass kore; brand accent #F45116 onno jaygay thaklo.
- **U02** Header consistency nirapod ongsho (order/width/cart match jotota safe).
- **U03** Mobile nav overflow affordance.
- **U04** Hero carousel Pause/Play + focus-e rotate bondho.
- **U05** Placeholder contrast + persistent field hint.
- **U06** Affiliate gate visible h1 + shell-consistent brand/CTA.
- **U07/U14** Hero + sign-in generic copy komano/specific.
- **U08** PDP clutter: not-rated/0-sold single state, price/save sajano.
- **U09** Wholesale fold: hero/nav compact.
- **U10** Seller register duplicate stepper/overview collapsed, form fold-er upore.
- **U11** App badge coming-soon compact.
- **U12** Policy page side-TOC pattern jotota CSS-e hoy.
- **U13** Help Center Bangladesh article age; NZ/EU/Korea collapsed "Other countries".
- **U17** Affiliate duplicate heading sorano (shell title-i ekmatro).
- **U18** Seller topbar search min-width, mid-width compact.
- **U19** Checkout COD duplicate label dedupe.
- **U20** PDP/compare loading skeleton — "Product not found"/empty flash nai.
- **U21** Admin sidebar long label wrap + full-name title/aria.
- **U22** Order date Asia/Dhaka consistent.
- **F04** Social button coming-soon sposhto disabled.
- **F05** Image search filename-based label agei sposhto.
- **F07** Payment simulation label consistent.
- **F09** 24/7 support claim sot kora.
- **F10** PDP report local-save label sposhto.
- **F14** Newsletter availability CTA-r age.
- **F18** Backend CORS preflight + rate-limit integration test fix chesta (main.rs/config.rs).

## Ki baki roilo, keno (Mahin-er siddhanto/backend boro kaj)
- F03 Password reset — email service siddhanto baki.
- F04 Social OAuth wiring — provider credential siddhanto.
- F05 Visual image search — recognition backend lagbe.
- F06 Wholesale RFQ server-side + supplier inbox.
- F07/F16 Payment gateway, affiliate payout rail, affiliate KYC.
- F15 Seller B2B/promotions/shipping server persistence.
- F17 Admin ads/backup backend, automated backup.
- F14 Newsletter backend.
- Payment gateway/ledger/settlement ekhono nai (audit 2026-12-09) — fake taka dekhano hoyni, honest state rakha.

## Bodlano file
Frontend: public/index.html, public/commerce.html, public/sw.js (v117), market-assets/{market.css,auth-modal.css,auth.js,market.js,suite.js,storefront.js,storefront.css,suite.css,seller.js,affiliate.js,affiliate-links.js,affiliate-money.js,affiliate-account.js,admin.css,admin.js,help.js}
Backend: backend/src/main.rs, backend/src/config.rs (+ pull-e asa auth.rs/products.rs/discovery.js tomar commit theke)
Ei file: CODEX-UPDATE-2026-12-10.md

## Test
- npm run check pass (31 frontend module linked).
- node --check prottek bodlano JS pass.
- Live verify restart-er por (site/admin/affiliate 200).
- Visual browser check sob page-e hoyni — 1080px seller topbar, admin sidebar wrap, PDP skeleton chokhe dekhe nio.

## Sotorkota / porer kajer poramorsho
- DB, uploads, .live-env, backups, scan, systemd credential kokhono chhobe na / push-e pathabe na.
- Palette token-i reuse, notun brand colour noy; shell bodlale SW CACHE_VERSION bump badhyo.
- Deploy watchdog (nook-deploy-watch, 10s poll) ready kintu SSH deploy key GitHub-e add baki (title nook-deploy-watch-readonly, read-only) — add hole tomar push auto pull+live hobe. Totodin push korle Mahin/Muse-ke janio pull korte.
- Porer kaj: F03 email service siddhanto niye password reset, F06 RFQ server, payment/ledger plan — Mahin-er siddhanto chara shuru koro na.
- Ek file-e dujon parallel edit noy; suite.js/seller.js boro file, minimal diff.

— Muse (Zorin), Mahin-er order-e
