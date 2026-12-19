# Nook Design System — v2 (2026-12-19)

> **User override:** FULL-WIDTH layout (Mahin, confirmed 2026-12-19). The
> Design v2 spec's 1280px container does NOT apply; content runs
> edge-to-edge behind responsive gutters. Everything else follows the spec
> (`nook-design-v2-spec.md`).

## Implementation shape

No framework/build step exists (static `public/` + Node `server.mjs`).
Design v2 is four CSS layers loaded **last**, in this order, evolving the
existing sheets instead of replacing them:

| File | Owns |
|---|---|
| `public/market-assets/design-v2.css` | Tokens, base, buttons, inputs, badges, modals/drawers, toasts, skeletons, empty/error, tables, reduced motion |
| `public/market-assets/design-v2-commerce.css` | Header/utility/search/category nav/mega menu, hero/trust/categories, footer, mobile bottom nav |
| `public/market-assets/design-v2-shop.css` | Product grid/card, SuperDeals, listing/filters, product details, cart, checkout |
| `public/market-assets/design-v2-account.css` | Auth, account/orders/wishlist, storefront, seller, admin, affiliate, static/legal/404 |

Wired into all 38 HTML shells (buyer/wholesale get all four;
admin/affiliate/shop/static get tokens + account layer). Selectors were
grep-verified against real HTML/JS before styling; dead selectors removed.

## Color tokens

- Brand accent `#F45116` (logo/highlights/large graphics only — ~3.5:1,
  never small text). CTA `--brand-600 #D9380B` (white on it 4.65:1 AA),
  hover `#B82E09`, pressed `#952508`, soft `#FFF3EF` / `#FFE3D9`.
- Page `#F5F6F8`, surface `#FFFFFF`, muted surface `#F8FAFC`.
- Text `#171A21`, secondary `#4B5563`, muted `#5F6F84` (≥4.68:1).
- Borders `#E2E5E9`, strong `#CBD0D7`, divider `#E8EAED`.
- Semantic success/warning/error/info with bg pairs; error text
  `#B91C1C`; rating `#D97706`; focus ring `#2563EB`.

## Typography

Self-hosted Jakarta (Latin) + Bricolage (display/logo), Noto Sans Bengali
fallback, system fallbacks; no external downloads added. Scale: hero
36/44, page title 28/36, section 22/30, product 14/20, price 20/26,
detail price 32/40, body 14/22, secondary 13/18, meta 12/18 (nothing
meaningful below 12px), input 16px (iOS zoom guard). Tabular numerals
for prices/totals/timers. Bengali line-height 1.65 body / 1.5 headings.

## Spacing, radius, shadow, z-index

4px scale (`--space-1..20`). Gutters `--page-gutter` 12/16/20/24px.
Radius xs4 sm6 md8 lg12 xl16 sheet20 full. Shadows elevation-only.
Z-index tokens per spec §37 (scrims 700, drawers 800, toasts 900);
legacy header stacking (75/80/90) preserved to avoid inverting tested
layers.

## Components

Buttons (primary/secondary/outline/ghost/danger, 44px min target,
loading spinner absolute so width never shifts), inputs (48px auth /
44px dense, 16px font, AA error text), badges/pills/chips, product card
(1/1 image, 2-line title reserve, wishlist/quick-add 44px targets,
tabular price), modals/drawers/dropdowns, toasts (white card, type
border), skeletons, empty/error states (80px icon), tables (56px rows,
13px headers), pagination.

## Responsive behavior

Breakpoints 480/768/1024/1280/1536. Product grid 2 cols mobile → 3/4/5/6
→ auto-fill ≥190px at 1536+ (full-width). Header: utility bar ≥1024,
two-row mobile (logo+actions, full-width search), bottom nav 64px +
safe-area. No global `overflow-x:hidden` anywhere — overflow fixed at
source. No visible scrollbars (standing user order). EN+BN both styled;
fixed heights converted to min-heights so Bengali never clips.

## Usage example

New page: link existing sheets first, then the four v2 layers in order.
Use tokens (`var(--brand-600)`, `var(--space-4)`, `var(--page-gutter)`)
with literal fallbacks. Never add a container max-width cap.
