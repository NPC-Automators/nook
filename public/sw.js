/* Nook Market service worker (PK-X1).
 *
 * Strategy:
 *  - App shell (HTML + CSS + favicon): cached on install, served
 *    stale-while-revalidate. Bump CACHE_VERSION when the shell changes.
 *  - Product images (/uploads/* seller/catalogue photos, plus the
 *    legacy /market-assets/products/* path): stale-while-revalidate
 *    in a separate runtime cache, capped by entry count and
 *    per-entry size — a stale product photo is harmless.
 *  - API calls (/api/*): NETWORK ONLY, never cached, never served stale.
 *    The catalogue starts empty (demo data was wiped) and must stay honest:
 *    serving a cached product list would present demo data as real.
 *  - Navigations: network-first, falling back to the cached shell
 *    plus an injected offline notice (Loop 29) so the site still
 *    opens offline and says why live data is missing. API JSON is
 *    never cached as an offline fallback.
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
const CACHE_VERSION = "nook-v175"; // Design v2 frontend overhaul (full-width), 2026-12-19 (was v174)
const SHELL_CACHE = `nook-shell-${CACHE_VERSION}`;
const IMAGE_CACHE = `nook-images-${CACHE_VERSION}`;

/* Versioned paths (account-fix 2026-12-09): must match the URLs
   server.mjs rewrites into HTML, so the install-time cache.addAll
   fetches fresh files instead of Cloudflare's 4h-cached copies.
   Council Loop 29 (E8 P3-1): NO `?v=` suffix. Runtime requests are
   path-only (Loop 26), so `?v=` precache keys never equalled the
   runtime keys and staleWhileRevalidate stored a second copy of
   every shell file (25 entries/3.0 MB -> 48/6.0 MB after two
   pages). The versioned PATH segment alone defeats the
   Cloudflare cache and the old worker's ignoreSearch match, so
   the canonical key is now exactly the runtime URL. */
const asset = (name) => `/market-assets/${CACHE_VERSION}/${name}`;
/* Scan 2026-12-18 P1 #23: every CACHE_VERSION bump re-precached
   2.61 MB (suite.js 863 KB + store-language.js 475 KB + …) even
   for a one-line fix. Precache is now the critical shell only
   (~0.43 MB: home/commerce HTML, core CSS, api/auth/pwa JS,
   favicon, manifest, 192 icon). Everything else — suite.js,
   store-language.js, market/storefront/discovery/taxonomy/
   icons/catalog/shortcuts JS, storefront/auth-modal CSS,
   512/maskable icons — is runtime-cached stale-while-revalidate
   on first actual use (fetch handler below), so a visited page
   still works offline; only a never-visited commerce view
   needs one online load first. CACHE_VERSION deliberately NOT
   bumped here — the coordinator bumps it for the wave; the
   byte-changed worker still updates and pruneLazyShellEntries
   sheds the de-precached copies from the existing cache. */
const SHELL_FILES = [
  "/",
  "/commerce.html",
  asset("market.css"),
  asset("suite.css"),
  asset("home-redesign.css"),
  asset("design-v2.css"),
  asset("design-v2-commerce.css"),
  asset("design-v2-shop.css"),
  asset("design-v2-account.css"),
  asset("api.js"),
  asset("auth.js"),
  asset("pwa.js"),
  "/favicon.ico",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
];

/* Scan 2026-12-18 (WebSec tail): classification used the raw
   pathname, so an encoded API path (/%61pi/v1/…, /api%2fv1/…)
   missed the network-only branch and its JSON could be stored
   by the static stale-while-revalidate handler. Classify on
   the decoded, slash-collapsed path. */
function decodedPath(url) {
  try {
    return decodeURIComponent(url.pathname).replace(/\/{2,}/g, "/");
  } catch {
    return url.pathname;
  }
}
function isApiRequest(url) {
  const path = decodedPath(url);
  return path === "/api" || path.startsWith("/api/");
}

/* Council Loop 39 round 2: backend probe spellings are network
   only, exactly like API JSON. They used to fall into the
   stale-while-revalidate static branch, so a SW-controlled
   fetch("/ready") could be answered with a cached 200 (masking a
   dead backend) and the `no-store` probe JSON was stored in the
   shell cache. Exact-match set mirrors server.mjs PROBE_PATHS.
   CACHE_VERSION deliberately NOT bumped (Loop 39 order): the
   byte-changed worker still updates under the same cache name. */
const PROBE_PATHS = new Set([
  "/health",
  "/health/",
  "/healthz",
  "/ready",
  "/ready/",
  "/readyz",
]);

function isProbeRequest(url) {
  return PROBE_PATHS.has(decodedPath(url));
}

function isProductImage(url) {
  /* Council Loop 28 (E8 P3): this only matched
     /market-assets/products/*, but real product images are
     /uploads/*.webp — the image cache was a dead path and no
     nook-images-* cache was ever created. Match both. */
  const path = decodedPath(url);
  return (
    path.startsWith("/uploads/") ||
    path.startsWith("/market-assets/products/")
  );
}

/* Loop 28: bound the runtime image cache so a long browsing
   session cannot grow it without limit (493 catalogue images
   today, seller uploads unbounded). Oldest entries are evicted
   past the count cap; a single oversized response is never
   stored. 200 x typical ~13 KiB webp ≈ 2.6 MiB typical. */
const IMAGE_CACHE_MAX_ENTRIES = 200;
const IMAGE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

async function cacheImageResponse(cache, request, response) {
  const declared = Number(response.headers.get("content-length"));
  const size =
    Number.isFinite(declared) && declared > 0
      ? declared
      : (await response.clone().blob()).size;
  if (size > IMAGE_CACHE_MAX_ENTRY_BYTES) return;
  /* Delete first so a revalidated image moves to the newest end
     of the key order the trim below evicts from. */
  await cache.delete(request, { ignoreSearch: true });
  await cache.put(request, response);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - IMAGE_CACHE_MAX_ENTRIES; i += 1) {
    await cache.delete(keys[i]);
  }
}

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.allSettled(SHELL_FILES.map((f) => cache.add(f))))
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

/* Council Loop 29 (E8 P3-1): canonical shell key. A versioned
   asset requested with any query (`?v=…` from an older page/worker)
   is stored under its path-only URL — the same key the precache
   and runtime requests use — so one file can never occupy two
   shell entries. Other paths keep their exact request key. */
function canonicalShellKey(request) {
  const url = new URL(request.url);
  if (/^\/market-assets\/nook-v\d+\//.test(url.pathname) && url.search) {
    url.search = "";
    return url.href;
  }
  return request;
}

/* Council Loop 29 (E8 P3-1): evict legacy duplicate shell keys
   left by the old `?v=` precache / runtime double-store. A
   query-carrying key is deleted ONLY when its path-only canonical
   twin is already in the cache, so the sole copy of an asset is
   never dropped (e.g. if this install's addAll failed). */
async function dedupeShellCache() {
  const cache = await caches.open(SHELL_CACHE);
  const keys = await cache.keys();
  const hrefs = new Set(keys.map((key) => key.url));
  await Promise.all(
    keys
      .filter((key) => {
        const url = new URL(key.url);
        if (!url.search) return false;
        url.search = "";
        return hrefs.has(url.href);
      })
      .map((key) => cache.delete(key)),
  );
}

/* Council Loop 30 (fix-server): shed the lazy seller/help/
   contact files earlier precaches stored in THIS shell cache
   (same CACHE_VERSION, so the cache itself is kept). Runs on
   activate only — a copy runtime-cached by actually visiting
   seller/help/contact afterwards stays until the next worker
   update, which is the offline-after-first-visit contract. */
async function pruneLazyShellEntries() {
  const cache = await caches.open(SHELL_CACHE);
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((key) =>
        /^\/market-assets\/nook-v\d+\/(?:seller\.js|seller-landing\.css|help\.js|contact\.js|suite\.js|store-language\.js|market\.js|storefront\.js|storefront\.css|discovery\.js|taxonomy\.js|icons\.js|catalog\.js|suite-data\.js|shortcuts\.js|auth-modal\.css)$/.test(
          new URL(key.url).pathname,
        ),
      )
      .map((key) => cache.delete(key)),
  );
}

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
      .then(() => dedupeShellCache().catch(() => {}))
      .then(() => pruneLazyShellEntries().catch(() => {}))
      .then(() => self.clients.claim()),
  );
});

/* Bounded runtime shell cache (scan 2026-12-18, Performance:
   SW runtime cache unbounded). Runtime entries beyond the cap
   are evicted oldest-first; precached SHELL_FILES are never
   evicted by the trim. */
const SHELL_RUNTIME_MAX_ENTRIES = 120;
async function trimShellCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= SHELL_RUNTIME_MAX_ENTRIES) return;
  const precached = new Set(
    SHELL_FILES.map((file) => new URL(file, self.location.origin).href),
  );
  let excess = keys.length - SHELL_RUNTIME_MAX_ENTRIES;
  for (const key of keys) {
    if (excess <= 0) break;
    const url = new URL(key.url);
    url.search = "";
    if (precached.has(url.href)) continue;
    await cache.delete(key);
    excess -= 1;
  }
}

/* Stale-while-revalidate: serve the cached copy at once, refresh it in
   the background for next time. Only ever used for shell files and
   product images — never for API JSON. */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then((response) => {
      /* Loop 30: only a full 200 may enter the cache — cache.put
         rejects a 206 partial response (unhandled rejection) and
         a stored slice would poison later full-body matches. */
      const cacheControl = response?.headers.get("cache-control") ?? "";
      if (
        response &&
        response.status === 200 &&
        !/\bno-store\b/i.test(cacheControl)
      ) {
        if (cacheName === IMAGE_CACHE) {
          /* Clone synchronously, store/trim in the background —
             the page never waits on cache bookkeeping. */
          cacheImageResponse(cache, request, response.clone()).catch(
            () => {},
          );
        } else {
          /* Loop 29 (E8 P3-1): store under the canonical
             path-only key, never a second query-carrying copy. */
          cache
            .put(canonicalShellKey(request), response.clone())
            .then(() => trimShellCache(cache))
            .catch(() => {});
        }
      }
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

/* Council Loop 29 (E8 P3-2): offline navigation served the cached
   shell with eternal skeleton cards and no explanation — API JSON
   is network-only by design (never serve a stale catalogue/order/
   cart as current; caching it is a product decision, not made
   here), so the honest fix is a visible notice. Inject a bilingual
   banner into the CACHED HTML only (the online response is never
   touched): fixed bar, dismissible, auto-hides on `online`, with a
   reload action. Wording says "connection lost", not "you are
   offline" — a dead origin while online lands here too. */
const OFFLINE_BANNER =
  '<div id="nook-offline-notice" role="status" style="position:fixed;inset:0 0 auto 0;z-index:2147483647;background:#1f2937;color:#fff;font:600 14px/1.45 system-ui,sans-serif;padding:10px 44px 10px 16px;text-align:center">' +
  "Connection lost — showing the saved page. Live products can't load right now. " +
  "সংযোগ বিচ্ছিন্ন — সংরক্ষিত পেজ দেখানো হচ্ছে। এখন লাইভ পণ্য লোড হবে না। " +
  '<button type="button" onclick="location.reload()" style="margin-left:8px;background:#f45116;color:#fff;border:0;border-radius:6px;padding:4px 12px;font:inherit;cursor:pointer">Reload / আবার চেষ্টা</button>' +
  '<button type="button" aria-label="Dismiss" onclick="document.getElementById(\'nook-offline-notice\').remove()" style="position:absolute;right:8px;top:6px;background:none;border:0;color:#fff;font-size:18px;cursor:pointer">×</button>' +
  "</div>" +
  "<script>addEventListener('online',function(){var n=document.getElementById('nook-offline-notice');if(n)n.remove()})</" +
  "script>";

async function offlineShellResponse(url) {
  /* Council Loop 36 (E8 P3): /commerce.html is precached but
     was never used as the offline fallback — every offline
     navigation got the cached "/" home shell, so a commerce
     deep link (PDP/cart/checkout) opened the wrong page
     offline. Serve the precached commerce shell for
     /commerce.html navigations (its JS reads the live query,
     so ?view=… still routes correctly); a cache-evicted
     commerce shell falls back to "/" as before, and every
     other route keeps the existing "/" behaviour. */
  const isProductUrl =
    url && /^\/(?:product|p)\/[^/]+$/.test(url.pathname);
  const cached =
    (url && (url.pathname === "/commerce.html" || isProductUrl)
      ? await caches.match("/commerce.html", { ignoreSearch: true })
      : null) || (await caches.match("/", { ignoreSearch: true }));
  if (!cached) {
    return new Response("Offline — Nook needs a connection to load.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  try {
    let html = await cached.clone().text();
    if (!html.includes("</body>")) return cached;
    /* v167: an offline /product/<slug>-<id> navigation gets the
       precached commerce shell, which routes off ?view=&id= —
       stamp them from the path (trailing uuid, else last hyphen
       token) before suite.js boots, preserving ?ref= etc. The
       online page gets the exact id from the server boot
       script; offline this is best-effort and the offline
       banner below still explains live data is missing. */
    if (isProductUrl && html.includes("<head>")) {
      const segment = url.pathname.split("/").pop() || "";
      const uuid = segment.match(
        /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
      );
      const productId = uuid ? uuid[1] : segment.split("-").pop();
      if (productId) {
        const boot =
          "<script>(function(){try{var u=new URL(location.href);" +
          'u.searchParams.set("view","product");' +
          "u.searchParams.set(\"id\"," +
          JSON.stringify(productId) +
          ");history.replaceState(null,\"\",u.pathname+u.search+u.hash);}catch(e){}})();</" +
          "script>";
        html = html.replace("<head>", "<head>" + boot);
      }
    }
    /* Fresh Response: the cached Content-Length/ETag describe the
       un-bannered body and must not be replayed. */
    return new Response(html.replace("</body>", `${OFFLINE_BANNER}</body>`), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return cached;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!isSameOrigin(url)) return; // Cross-origin: let the browser handle it.

  // API JSON: network only. Never cache, never serve a stale catalogue,
  // order, cart or auth response as if it were current. Probe JSON
  // (Loop 39 round 2) likewise: a cached probe verdict is a false
  // health signal, and a probe navigation must never fall back to
  // the offline shell.
  if (isApiRequest(url) || isProbeRequest(url)) return;

  /* Council Loop 30 (fix-server): Range requests go straight to
     the network. The server now answers real 206/416 slices
     (static + uploads); serving the cached full 200 here would
     silently defeat media seeks / resumable downloads for every
     SW-controlled client, and a 206 must never be cached. */
  if (request.headers.has("range")) return;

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
          /* Council Loop 31 (fix-server): only the plain home
             shell may refresh the "/" offline copy. Every
             navigation used to overwrite it, so visiting a
             department/help/product/legal page replaced the
             offline home shell with that page's HTML (server-
             injected per-entity meta included).
             Loop 32 round2: any query at all disqualifies —
             /?sub=zzz, /?q=…, /?lang=bn carry server-injected
             per-URL head verdicts (noindex, pinned titles) that
             must not become the offline home shell. Bare "/"
             only. CACHE_VERSION deliberately NOT bumped. */
          if (
            response &&
            response.ok &&
            (url.pathname === "/" || url.pathname === "/index.html") &&
            !url.search
          ) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy)).catch(() => {});
          }
          return response;
        })
        /* Loop 29 (E8 P3-2): cached shell + offline notice
           banner instead of silent eternal skeletons.
           Loop 36: the URL picks the shell (commerce vs /). */
        .catch(() => offlineShellResponse(url)),
    );
    return;
  }

  // Other same-origin static assets (CSS/JS/fonts): stale-while-revalidate.
  event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
});
