# Frontend Test Report — Design v2 (2026-12-19)

Labels: PASS / FAIL / BLOCKED / NOT RUN / NOT APPLICABLE.
Nothing unexecuted is marked PASS.

## Commands executed

| Check | Result |
|---|---|
| `node --check` every `public/market-assets/*.js` + `server.mjs` + `sw.js` | PASS (all syntax-valid) |
| CSS brace/paren balance, all 4 v2 sheets | PASS |
| Selector existence grep (commerce 141, shop 249 classes) | PASS (0 missing) |
| `var()` resolution in v2 sheets | PASS |
| Live curl `/`, `/commerce.html`, admin + affiliate subdomains | PASS (200) |
| Live curl 4 v2 sheets at `/market-assets/nook-v175/…` | PASS (200, full bytes) |
| Live `sw.js` contains `nook-v175` | PASS |
| Headless Chromium screenshots (local :3000, proxy blocks external) | PASS, see below |

Build: NOT APPLICABLE (no build step). Lint: NOT RUN (none configured).
Type-check: NOT APPLICABLE. Unit tests: NOT RUN (frontend has none;
backend tests untouched by this change).

## Viewports verified (screenshots in `docs/screenshots/after/`)

Home at 320/390/768/1024/1440/1920, home BN 390, categories 1440,
cart 390. Defects found and fixed during QA: hero trust pills clipped
(desktop), tile copy under photos, mobile cart wrapping to its own row
(390 + 320), mobile trust-pill collapse. Final 1440/390/320/BN/1920
shots re-taken after fixes.

Not screenshot-verified: authenticated interiors (account with data,
cart with items, checkout submit, seller/admin/affiliate dashboards) —
no test login used; CSS selectors grep-verified only. Mahin's own
browser check (Ctrl+Shift+R) still owed, per standing proof rule.

## Accessibility observations

AA contrast computed for CTA/muted/error/rating (see DESIGN_SYSTEM).
44px targets, focus-visible 3px offset, reduced-motion kill-switch,
Bengali line-height guards, 16px inputs. Screen-reader/AT run: NOT RUN.
Lighthouse/CWV: NOT RUN.

## Performance measurements (actual)

4 v2 sheets: 258KB raw / ~47KB gzipped combined, added on top of
existing ~145KB gz storefront CSS (audit A-04). No JS added (countdown
timer removed). Image variants still absent (A-05). This is a real
perf cost traded for consistency; bundle splitting remains future work.

## Known limitations

- Just-for-you home cards changed from approved-replica horizontal rows
  to vertical spec §15 cards; utility bar now visible on home; search
  border 2px orange; bottom nav 64px. Mahin should eyeball before
  calling the replica preserved.
- Sticky offsets (PDP buy-box/cart summary `top:96px`) vs new header
  height (~108px desktop) not rendered-verified on PDP.
- Header boot reserve in commerce.html may be stale vs new header
  height — possible CLS on tablet.
- Deferred JS/markup items listed in FRONTEND_CHANGELOG.md.
