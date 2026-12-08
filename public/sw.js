/* Nook Market service worker (PK-X1).
 *
 * Strategy:
 *  - App shell (HTML + CSS + favicon): cached on install, served
 *    stale-while-revalidate. Bump CACHE_VERSION when the shell changes.
 *  - Product images (/market-assets/products/*): stale-while-revalidate in
 *    a separate runtime cache — a stale product photo is harmless.
 *  - API calls (/api/*): NETWORK ONLY, never cached, never served stale.
 *    The catalogue starts empty (demo data was wiped) and must stay honest:
 *    serving a cached product list would present demo data as real.
 *  - Navigations: network-first, falling back to the cached shell so the
 *    site still opens offline.
 */
/* P0-RENDER 2026-11-30: v2 drops the v1 cache, which holds the pre-fix
   (blank-render) JS — the old service worker served it stale-while-
   revalidate, so a version bump is the only way to evict it. */
/* F-SW-STALE 2026-12-01 (Loop 2): v4 — Loop 1 changed 12 shell files
   without bumping the version, so every browser that had installed
   the v3 worker kept serving the OLD cached CSS/JS and the user saw
   100% unchanged. The version bump is the ONLY deterministic eviction:
   stale-while-revalidate refreshes in the background, but a long-open
   tab, a closed tab, or a dead tunnel origin can leave the old cache
   in place indefinitely. RULE: bump CACHE_VERSION on ANY shell/JS
   change, before the fix is claimed — never after. */
/* F-SW-STALE follow-up (Loop 4 W2): v7 — suite.css (X2 mask, cart
   thumb), seller-landing.css (X7 fieldset, X8 file pickers) edited;
   market.css untouched this loop. Same rule, applied again. */
/* F100-L11 W1: v14 — suite.js (supplier "—" fallbacks, PDP 404 stops
   the retry ladder, addCart toast from the fresh response) +
   catalog.js (fetchProductDetail surfaces the HTTP status) edited. */
/* F100-L15 W1: v19 — suite.js (review modals + returns policy BN,
   seller-sidebar fade toggle), store-language.js (review + policy
   keys), suite.css (seller-sidebar fade) edited. */
/* SELLER-LANDING-REBUILD 2026-12-05: v35 — seller.js (slr landing,
   draft-sync on render, register steps diagram), seller-landing.css
   (slr tokens/layout), store-language.js (BN keys for the new
   landing strings) edited. */
/* AUTH-MODAL 2026-12-06: v38 — auth.js (premium split-layout modal),
   auth-modal.css (new, scoped to dialog.auth-premium), store-language.js
   (BN keys for the new auth strings), index.html + commerce.html
   (auth-modal.css link) edited. */
/* SOCIAL-LOGIN 2026-12-06: v39 — auth.js (Google/GitHub/Apple
   coming-soon buttons + note), auth-modal.css (social row styles +
   tighter right-column spacing), store-language.js (6 BN keys). */
/* DEMO-VISUAL-SWEEP 2026-12-06: v41 — site-wide demo wording removed:
   store-language.js (23 keys rewritten, 11 dead/demo keys deleted incl.
   dup :1079/:1080, orphan :1090), suite.js / seller.js / market.js /
   help.js (visible strings + KYC "Demo" badge + DS badges + both
   "Try the demo seller" buttons dropped), suite-data.js
   (displayStoreName() masks seed "Demo Store" at display layer only),
   index/commerce/wholesale footers, terms/privacy/seller-terms/
   accessibility rewrites, manifest description, seller-landing.css
   (orphaned .slr-demo rules deleted). demoSellerLogin() + backend demo
   accounts untouched for internal testing. */
/* AUTH-DEMO-WIPE + ALIGN 2026-12-06: v40 — auth.js (demo block removed
   from the modal; demoSellerLogin kept for seller.js landing only),
   auth-modal.css (login-mode vertical rhythm, social buttons 52x48,
   demo rules deleted), store-language.js (13 modal-only demo keys
   removed), suite.css (dead .demo-login-btns rules removed). */
/* WAVE-2 FULL SCAN 2026-12-06 (FX5 gatekeeper): v45 — FX1 (seller.js
   password scrub, double-submit guards, idempotency key, BN digits),
   FX2 (market.js/storefront.js BN badges, rail cap, brand facet,
   seller pin), FX2b (card-notes wrapper + reserve), FX6 (all 5 CSS
   incl. auth-modal tokens, header collapse, gate centering, legal
   red->orange). Single bump for the whole wave-2 batch. */
/* ACCOUNT-FIX 2026-12-09: v85 — Cloudflare overrides origin no-cache
   on JS/CSS/sw.js with max-age=14400, so browsers ran pre-fix JS for
   up to 4h. server.mjs now rewrites HTML asset refs to
   /market-assets/nook-v85/<file>?v=nook-v85 (path segment defeats
   this worker's ignoreSearch shell match + the CF cache), pwa.js
   registers /sw.js?v=nook-v85 with updateViaCache:"none" + update(),
   and SHELL_FILES below use the same versioned paths. */
const CACHE_VERSION = "nook-v85"; // Account-fix (asset cache-busting, SW update flow), 2026-12-09
const SHELL_CACHE = `nook-shell-${CACHE_VERSION}`;
const IMAGE_CACHE = `nook-images-${CACHE_VERSION}`;

/* Versioned paths (account-fix 2026-12-09): must match the URLs
   server.mjs rewrites into HTML, so the install-time cache.addAll
   fetches fresh files instead of Cloudflare's 4h-cached copies. */
const asset = (name) => `/market-assets/${CACHE_VERSION}/${name}?v=${CACHE_VERSION}`;
const SHELL_FILES = [
  "/",
  "/index.html",
  "/commerce.html",
  asset("market.css"),
  asset("storefront.css"),
  asset("suite.css"),
  asset("market.js"),
  asset("api.js"),
  asset("auth.js"),
  asset("suite-data.js"),
  asset("discovery.js"),
  asset("taxonomy.js"),
  asset("icons.js"),
  asset("store-language.js"),
  asset("storefront.js"),
  asset("catalog.js"),
  asset("suite.js"),
  asset("seller.js"),
  asset("seller-landing.css"),
  asset("auth-modal.css"),
  asset("help.js"),
  asset("contact.js"),
  asset("pwa.js"),
  asset("shortcuts.js"),
  "/favicon.ico",
];

function isApiRequest(url) {
  return url.pathname.startsWith("/api/");
}

function isProductImage(url) {
  return url.pathname.startsWith("/market-assets/products/");
}

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
      .catch(() => {
        /* A failed shell file must not break activation; the runtime
           caches below still fill in on later visits. */
      }),
  );
});

/* pwa.js posts this to a waiting worker so an update activates
   immediately instead of waiting for every tab to close
   (account-fix 2026-12-09). Install already skipWaiting()s; this
   covers workers that reached "waiting" before that ran. */
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("nook-") && key !== SHELL_CACHE && key !== IMAGE_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/* Stale-while-revalidate: serve the cached copy at once, refresh it in
   the background for next time. Only ever used for shell files and
   product images — never for API JSON. */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);
  if (cached) {
    network.catch(() => {});
    return cached;
  }
  const fresh = await network;
  if (fresh) return fresh;
  return new Response("Offline — Nook could not load this.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!isSameOrigin(url)) return; // Cross-origin: let the browser handle it.

  // API JSON: network only. Never cache, never serve a stale catalogue,
  // order, cart or auth response as if it were current.
  if (isApiRequest(url)) return;

  // Product images: stale-while-revalidate.
  if (isProductImage(url)) {
    event.respondWith(staleWhileRevalidate(request, IMAGE_CACHE));
    return;
  }

  // Navigations: network first, cached shell when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy)).catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches.match("/", { ignoreSearch: true }).then(
            (cached) =>
              cached ||
              new Response("Offline — Nook needs a connection to load.", {
                status: 503,
                headers: { "Content-Type": "text/plain; charset=utf-8" },
              }),
          ),
        ),
    );
    return;
  }

  // Other same-origin static assets (CSS/JS/fonts): stale-while-revalidate.
  event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
});
