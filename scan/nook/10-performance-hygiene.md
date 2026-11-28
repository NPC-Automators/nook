# Nook Market deep scan — Slice 10: Performance + code hygiene

- **Worker:** 10 of 10 · **Date:** 2026-11-27 (Dhaka, UTC+6)
- **Scope (exclusive edit ownership):** `server.mjs`, `package.json` only. Everything else read-only; fixes needed elsewhere are listed as exact proposals below.
- **Server:** `node server.mjs` on port 3000 (live throughout; see restart note at the end).
- **Verdict:** No critical issues. The two big performance gaps — **no compression** and **no caching** — were both in `server.mjs` and are now fixed and verified live. `npm run check` was silently skipping 121 KB of shipped JS; it now covers every JS file.

## Counts

| | Count |
|---|---|
| Issues found | **21** (0 critical · 3 major · 16 minor · 2 design) |
| Fixed (in `server.mjs` / `package.json`) | **8** (3 major · 5 minor) |
| Remaining (other files — proposals below) | **13** (11 minor · 2 design) |

## Measurements (live, http://localhost:3000)

Response times are 1–9 ms per asset on localhost; the bottleneck was bytes, not latency.

### Index first load (HTML + 3 CSS + 10 JS modules + 1 font, no images)

| | Bytes |
|---|---|
| Before fix (plain) | 484,001 |
| After fix (gzip) | 123,607 |
| Saving | **74%** |

14-asset parallel fetch wall time after fix: **0.19 s**.

### Per-asset sizes (plain → gzip)

| Asset | Plain | Gzip | Saving |
|---|---|---|---|
| `market-assets/seller.js` | 151,141 | 38,002 | 75% |
| `market-assets/suite.js` | 98,534 | 27,577 | 72% |
| `market-assets/catalog.js` | 61,864 | 12,368 | 80% |
| `market-assets/data/extra-products.js` | 61,773 | 11,403 | 82% |
| `market-assets/data/extra-reviews.js` | 59,443 | 2,961 | 95% |
| `market-assets/suite-data.js` | 53,591 | 9,565 | 82% |
| `market-assets/storefront.js` | 30,224 | 9,115 | 70% |
| `market-assets/market.js` | 29,149 | 9,992 | 66% |
| `market-assets/suite.css` | 39,217 | 7,628 | 81% |
| `market-assets/market.css` | 27,018 | 5,930 | 78% |
| `market-assets/storefront.css` | 25,609 | 6,076 | 76% |
| `index.html` | 11,392 | 3,220 | 72% |
| `commerce.html` | 3,774 | 1,366 | 64% |
| `sitemap.xml` | 8,059 | 625 | 92% |

Gzip round-trip verified byte-identical (md5) for `market.js` and `suite.css`.
Binary assets are correctly **not** gzipped: `n01.webp` 5,916 B, `jakarta.woff2` 27,348 B, `x1069.webp` 289,712 B unchanged with `Accept-Encoding: gzip`.

### Images

- 200 `.webp` files, **5.0 MB** total under `market-assets/products/`. Largest: `x1069.webp` 289,712 B, `x1010.webp` 159,056 B, `x1060.webp` 157,552 B.
- Grid page size is 18 products (`discovery.js:178`); home first paint also loads ~6 deal images + department tiles + strips.

## Found issues

| # | Severity | Issue | File / line |
|---|---|---|---|
| F-1 | major | No compression: every text asset served uncompressed (index first load 484 KB) | `server.mjs` (whole handler) |
| F-2 | major | No caching: `Cache-Control: no-cache` on **all** assets, no `ETag`/`Last-Modified`, no 304s — every page load re-downloaded everything | `server.mjs` (whole handler) |
| F-3 | major | `npm run check` did not cover `data/extra-products.js` (61,773 B) and `data/extra-reviews.js` (59,443 B) — 121 KB of shipped JS was never syntax-checked | `package.json:9` |
| F-4 | minor | 405 response had no `Content-Type` and no body | `server.mjs:48-51` (old) |
| F-5 | minor | 404 plain-text fallback had no `Content-Length` | `server.mjs` `sendNotFound` (old) |
| F-6 | minor | Missing MIME entries: `.avif`, `.gif`, `.mp4`, `.webmanifest` (none referenced today; defensive) | `server.mjs` `mime` map (old) |
| F-7 | minor | No `Referrer-Policy` header (only `nosniff` was set) | `server.mjs` (old) |
| F-8 | minor | First gzip implementation used callback `readFile` from `node:fs` with `await` — threw, fell through to the 404 handler for every gzip request. Caught by my own scratch-port test before going live | `server.mjs:2` (old) |
| R-1 | minor | Duplicate localStorage helpers: `market.js:102-113` defines `read`/`write` verbatim copies of `suite-data.js:153-165` (suite-data's `write` lacks the try/catch) | `public/market-assets/market.js:102-113` |
| R-2 | minor | Duplicate `badge` helper: `seller.js:120` vs `suite.js:242` (same markup, slightly different signatures) | `public/market-assets/seller.js:120`, `suite.js:242` |
| R-3 | minor | Dead function: `galleryThumbs` is a stub (`return entry;`), never called anywhere | `public/market-assets/suite.js:402-404` |
| R-4 | minor | Dead export: `categoriesWithStock` never referenced in any file | `public/market-assets/suite-data.js:201-203` |
| R-5 | minor | Dead files: `fonts/dm-sans.woff2` (36,932 B) + `fonts/instrument.woff2` (21,032 B) + `fonts/OFL-DM-Sans.txt` + `fonts/OFL-Instrument-Serif.txt` — zero references in any HTML/CSS/JS (only `jakarta.woff2` and `bricolage-grotesque.woff2` are used) | `public/fonts/` |
| R-6 | minor | Below-fold images load eagerly: `photo()` extra branch emits `<img>` without `loading="lazy"`; used by deal images, department tiles, home strips, product cards | `public/market-assets/market.js:95-98` |
| R-7 | minor | 26 CSS selectors defined in 2 files each (e.g. `.product-card`, `.deal-grid`, `.catalogue`, `.pdp` in `market.css` + `storefront.css` / `suite.css`) — winner depends on stylesheet load order | `public/market-assets/*.css` |
| R-8 | minor | `index.html`: module script `market.js` (line 20) sits between stylesheet links (19, 21, 22); only `jakarta.woff2` is preloaded while `suite.css` also needs `bricolage-grotesque.woff2`; `commerce.html` preloads no font | `public/index.html:13-22`, `public/commerce.html:8-11` |
| R-9 | minor | Largest product images unoptimized: `x1069.webp` 290 KB, `x1010.webp` 159 KB, `x1060.webp` 158 KB; single file per product, no responsive variants | `public/market-assets/products/` |
| R-10 | minor | No `Range` support: a `Range` request returns the full file with 200 (fine at ≤290 KB, no media streaming today) | `server.mjs` (by design, not implemented) |
| R-11 | minor | `robots.txt:3` sitemap URL is `http://localhost:3000/sitemap.xml`; all 65 sitemap `<loc>`s are localhost too — wrong on any public host | `public/robots.txt:3`, `public/sitemap.xml` |
| R-12 | design | No CSP / `X-Frame-Options` headers (only `nosniff` + `Referrer-Policy` now). Acceptable for this demo; needs a deliberate decision before any embedding or user input | `server.mjs` |
| R-13 | design | `npm run check` is syntax-only: no unused-export/dead-code lint and no runtime smoke test | `package.json` |

## Fixed

| # | Fix | File | Verification |
|---|---|---|---|
| F-1 | gzip (`zlib.gzipSync`) for compressible types (`text/*`, JS, JSON, XML, SVG, manifest) when the client sends `Accept-Encoding: gzip` and the file is > 1 KB; `Vary: Accept-Encoding`; already-compressed formats (webp/woff2/png/jpg/avif/gif/mp4/ico) excluded | `server.mjs` | Live on :3000: all 18 text assets return `Content-Encoding: gzip` at the sizes in the table above; byte-identical round-trip |
| F-2 | `ETag` (`"<size-hex>-<mtime-hex>"`) + `Last-Modified` on every 200; `If-None-Match` / `If-Modified-Since` → bodyless 304; `Cache-Control: public, max-age=3600, must-revalidate` for CSS/JS/fonts/images, `no-cache` kept for HTML/XML/TXT | `server.mjs` | Live: matching ETag → `304 0 B`; future `If-Modified-Since` → `304 0 B`; stale ETag → 200; per-type `Cache-Control` verified for `/`, `sitemap.xml`, `robots.txt`, CSS, JS, woff2, webp, favicon |
| F-3 | Added `node --check public/market-assets/data/extra-products.js` and `.../data/extra-reviews.js` to `check`; added `"test": "npm run check"` | `package.json:8-9` | `npm run check` exit 0; `npm test` exit 0; all 12 JS files pass `node --check` individually |
| F-4 | 405 now returns `Content-Type: text/plain`, `Content-Length`, body `Method not allowed`, keeps `Allow: GET, HEAD` | `server.mjs` | `POST /` → 405 with body; `PUT`/`OPTIONS` → 405 |
| F-5 | 404 plain-text fallback now sends `Content-Length` | `server.mjs` | `curl` 404 fallback carries length |
| F-6 | Added `.avif` → `image/avif`, `.gif` → `image/gif`, `.mp4` → `video/mp4`, `.webmanifest` → `application/manifest+json` | `server.mjs` | `node --check` passes; no such files exist yet to serve |
| F-7 | Added `Referrer-Policy: strict-origin-when-cross-origin` to 200/404/405 responses | `server.mjs` | Present in live response headers |
| F-8 | Fixed the gzip bug: `readFile` now imported from `node:fs/promises` instead of callback-based `node:fs` | `server.mjs:2` | Gzip requests that 404'd on the scratch port now return 200 with correct bodies (see verification) |

## Verified good (no issue — checked, not just assumed)

- **MIME types** correct for every served extension: html, css, js, webp, woff2, txt, xml, ico, json, svg, png, jpg.
- **404 behaviour:** branded `404.html` (1,212 B) for unknown paths, deep paths, unknown extensions, and directory paths; correct `Content-Type`; `HEAD` on a 404 returns headers with no body.
- **Traversal blocked:** `/..%2f..%2fserver.mjs` and `/%2e%2e/server.mjs` → 404.
- **Methods:** `POST`/`PUT`/`OPTIONS` → 405. `HEAD` returns correct `Content-Length` (including the gzipped length when gzip applies).
- **Query strings** ignored for routing: `/?department=deals` → 200.
- **Sitemap:** valid XML, 65 URLs; all 46 sitemap departments match `taxonomy.js` exactly (0 missing, 0 extra); all 17 sitemap views exist in the `suite.js:1062` pages map.
- **robots.txt** serves (67 B).
- **All 12 JS files** pass `node --check` (10 in `market-assets/` + 2 in `market-assets/data/` + `server.mjs`).
- **No missing referenced files:** all 195 product ids (91 in `catalog.js` + 104 in `data/extra-products.js`) have a base `.webp`; all 200 `.webp` files map to a product id; both referenced fonts exist; no `.avif`/`.gif`/`.mp4`/`.svg`/manifest references exist anywhere.
- **Module graph, no cycles:** `index.html` → `market.js` → suite-data, discovery, taxonomy, icons, store-language, storefront (catalog + data/* transitively); `commerce.html` → `suite.js` → discovery, icons, store-language, storefront, taxonomy, suite-data, seller. Entries are never imported by anything.
- **No `console.log` / `TODO` / `FIXME` / `debugger`** in shipped JS (only the server startup log line in `server.mjs`).
- **Lazy loading** is used for grid/search/mini cards (`suite.js:222,270`, `seller.js:981`, `market.js:97` non-deal branch); only the `photo()` extra branch is eager (R-6).

## Remaining items (with why not fixed by this slice)

All 13 remaining items need files outside my exclusive ownership (`server.mjs`, `package.json`), so they are proposals for the lead, not edits. None is critical; R-1–R-6 are small deletions/dedupes, R-7–R-9 are larger cleanups, R-10/R-12/R-13 are deliberate design decisions.

## Shared-file fix proposals (exact file / line / old → new)

### R-1 — Dedupe `read`/`write` (minor)
Step 1 — `public/market-assets/suite-data.js:160-165`, old:
```js
export function write(key, value) {
  localStorage.setItem("nook-market-" + key, JSON.stringify(value));
}
```
new:
```js
export function write(key, value) {
  try {
    localStorage.setItem("nook-market-" + key, JSON.stringify(value));
  } catch {
    /* The current session still works if storage is unavailable. */
  }
}
```
Step 2 — `public/market-assets/market.js:1`, old:
```js
import { productImage, products, bulkUnitPrice, esc, storeFor, cartItem, cartVariant, validCartKey, superDealBadge } from "./suite-data.js";
```
new:
```js
import { productImage, products, bulkUnitPrice, esc, storeFor, cartItem, cartVariant, validCartKey, superDealBadge, read, write } from "./suite-data.js";
```
Step 3 — delete `public/market-assets/market.js:102-113` (the local `read`/`write` definitions, identical to suite-data's).

### R-2 — Dedupe `badge` (minor)
`public/market-assets/suite-data.js`, after `superDealBadge` (~line 140), add:
```js
export const badge = (label, style = "") =>
  `<span class="suite-badge ${style}">${esc(label)}</span>`;
```
Then delete `public/market-assets/seller.js:120-121` (`const badge = (label, red = false) => ...`, replacing its call sites' second argument `red` with `"red"` when true) and `public/market-assets/suite.js:242` (`const badge = (label, style = "") => ...`), importing `badge` from `./suite-data.js` in both files. (Call-site audit needed before applying — `seller.js` passes a boolean, `suite.js` passes a style string.)

### R-3 — Delete dead `galleryThumbs` (minor)
`public/market-assets/suite.js:402-404`, old:
```js
function galleryThumbs(entry) {
  return entry;
}
```
new: *(delete the three lines; zero callers in any file)*

### R-4 — Delete dead export `categoriesWithStock` (minor)
`public/market-assets/suite-data.js:201-203`, old:
```js
export const categoriesWithStock = [
  ...new Set(products.map((item) => item.category)),
];
```
new: *(delete; zero references in any file)*

### R-5 — Delete dead fonts or wire them up (minor)
Delete `public/fonts/dm-sans.woff2`, `public/fonts/instrument.woff2`, `public/fonts/OFL-DM-Sans.txt`, `public/fonts/OFL-Instrument-Serif.txt` (58 KB + licences, zero references), **or** add `@font-face` rules for them if a design slice wants DM Sans / Instrument Serif. Do not delete the OFL texts if the fonts are kept.

### R-6 — Lazy-load the `photo()` extra branch (minor)
`public/market-assets/market.js:95-98`, old:
```js
const photo = (item, extra = "") =>
  extra ? `<img src="/market-assets/products/${item.id}${extra}.webp" alt="">`
        : productImage(item, "", 'loading="lazy"');
```
new:
```js
const photo = (item, extra = "") =>
  extra ? `<img src="/market-assets/products/${item.id}${extra}.webp" alt="" loading="lazy" decoding="async">`
        : productImage(item, "", 'loading="lazy"');
```
(Deal-carousel images are above the fold; if the first 1–2 deals must stay eager, pass an explicit eager flag for those call sites only.)

### R-8 — Fix head load order + preloads (minor)
`public/index.html:19-22`, old order: `market.css` link, `market.js` module script, `suite.css` link, `storefront.css` link.
new order: all three stylesheet links first, then the module script. Add after the existing jakarta preload (`index.html:12-18`) and in `commerce.html` head:
```html
<link rel="preload" href="/market-assets/bricolage-grotesque.woff2" as="font" type="font/woff2" crossorigin />
```

### R-11 — Fix sitemap host (minor)
`public/robots.txt:3`, old: `Sitemap: http://localhost:3000/sitemap.xml` → new: the public origin (e.g. the Pinggy/tunnel host) when deployed. Same host swap for all `<loc>` entries in `public/sitemap.xml` (all 65 are `http://localhost:3000/...` today).

## Cross-slice re-verification

`scan/nook/` was empty for the whole slice — no other slice's notes existed yet, so there was nothing to re-verify. Instead I re-verified cross-cutting facts another slice will rely on: sitemap departments vs `taxonomy.js` (exact match), sitemap views vs the `suite.js` pages map (all present), and product-id ↔ image-file coverage (195 ids, 200 files, zero gaps either way).

## Operational notes for the lead

1. **Watchdog restart during this slice (not initiated by me):** the live server's PID changed 7370 → 3037; `/tmp/nook-watchdog.log` records `2026-11-27T19:28:24Z nook server restarted`. I never stopped, killed, or restarted the port-3000 server. The watchdog's health check appears to have failed transiently while this slice was running `npm run check` + parallel curls on the shared 1.5-CPU cell, and its sanctioned restart path picked up the fixed `server.mjs`. Net effect is positive — the new code is now live on :3000 and every verification in this file was re-run against that live process — but the lead should know a restart happened mid-scan.
2. **My own `pkill` mistake:** while cleaning up a scratch test server I ran `pkill -f "/tmp/nook-test/server.mjs"`; the pattern matched my own shell's command line and killed my own exec session (SIGTERM). It also killed the scratch server (intended). It did **not** match the live server (`node server.mjs`). Lesson: use PID-based kills, never `pkill -f` with a pattern that appears in the invoking command. No stray processes remain; `/tmp/nook-test` was removed.
3. **Cache staleness trade-off (F-2):** static assets now cache for 1 hour (`max-age=3600, must-revalidate`) with ETag revalidation. During active editing, a returning browser can serve up to 1-hour-old CSS/JS/fonts/images; a hard refresh bypasses it. If the lead prefers zero staleness during the build, change `cacheControl()` in `server.mjs` to return `no-cache` for everything — the ETag/304 path still makes repeat loads cheap.
4. **No git push was made** (none ever, per instructions). Only `server.mjs` and `package.json` were edited.
