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
/* P0-SLOW 2026-11-30 (W5): v3 precaches the JS modules at install.
   The fetch handler below already serves same-origin JS
   stale-while-revalidate, but only AFTER one full slow load has
   warmed the cache — every file cost ~1 s TTFB through the tunnel
   on the first visit (~1 MB of JS in 15 files). Precaching warms
   the cache at install, so the first SW-controlled load serves the
   JS at once. RULE: bump CACHE_VERSION on any shell/JS change, or
   a stale worker strands the site on old code — same discipline
   as v2. */
const CACHE_VERSION = "nook-v3";
const SHELL_CACHE = `nook-shell-${CACHE_VERSION}`;
const IMAGE_CACHE = `nook-images-${CACHE_VERSION}`;

const SHELL_FILES = [
  "/",
  "/index.html",
  "/commerce.html",
  "/market-assets/market.css",
  "/market-assets/storefront.css",
  "/market-assets/suite.css",
  "/market-assets/market.js",
  "/market-assets/api.js",
  "/market-assets/auth.js",
  "/market-assets/suite-data.js",
  "/market-assets/discovery.js",
  "/market-assets/taxonomy.js",
  "/market-assets/icons.js",
  "/market-assets/store-language.js",
  "/market-assets/storefront.js",
  "/market-assets/catalog.js",
  "/market-assets/suite.js",
  "/market-assets/seller.js",
  "/market-assets/help.js",
  "/market-assets/pwa.js",
  "/market-assets/shortcuts.js",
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
