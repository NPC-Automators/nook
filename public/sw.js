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
const CACHE_VERSION = "nook-v117"; // Council Loop 45 (seller cold CLS, future-asset immutable guard, help corpus, brotli, facets tail), 2026-12-09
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
const SHELL_FILES = [
  /* Council Loop 31 (fix-server): "/" only — "/index.html" was a
     second precache copy of the same shell (offline fallback
     already matches "/" ignoreSearch). */
  "/",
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
  /* Council Loop 30 (fix-server): seller.js (502,905 B) +
     seller-landing.css (30,267 B) + help.js (153,089 B) +
     contact.js (26,602 B) leave the precache — 712,863 B every
     install paid up front for views most buyers never open.
     All four are lazy-loaded in the page now (suite.js dynamic-
     imports seller.js/contact.js; commerce.html injects
     help.js/contact.js only on their views; seller-landing.css
     is a commerce-only stylesheet), and the fetch handler below
     runtime-caches each one stale-while-revalidate the first
     time it is actually used, so offline seller/help/contact
     still work after a first online visit to those views.
     CACHE_VERSION deliberately NOT bumped (Loop 30 order): the
     byte-changed worker still updates, addAll refills the shell,
     and pruneLazyShellEntries() in activate sheds the copies
     earlier precaches already stored. */
  asset("auth-modal.css"),
  asset("pwa.js"),
  asset("shortcuts.js"),
  "/favicon.ico",
  /* Council Loop 34 (E5 P2): installable-manifest icons
     (192/512/maskable PNG) + the manifest itself precached so
     the installed app shell is complete offline.
     CACHE_VERSION deliberately NOT bumped (Loop 34 order): the
     byte-changed worker still updates and addAll refills the
     shell under the same cache name. */
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
];

function isApiRequest(url) {
  return url.pathname.startsWith("/api/");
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
  return PROBE_PATHS.has(url.pathname);
}

function isProductImage(url) {
  /* Council Loop 28 (E8 P3): this only matched
     /market-assets/products/*, but real product images are
     /uploads/*.webp — the image cache was a dead path and no
     nook-images-* cache was ever created. Match both. */
  return (
    url.pathname.startsWith("/uploads/") ||
    url.pathname.startsWith("/market-assets/products/")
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

/* Council Loop 29 (E8 P3-1): canonical shell key. A versioned
   asset requested with any query (`?v=…` from an older page/worker)
   is stored under its path-only URL — the same key the precache
   and runtime requests use — so one file can never occupy two
   shell entries. Other paths keep their exact request key.
   Council Loop 43 (E8 P3-2): standalone pages' modules import
   UNVERSIONED /market-assets/api.js + store-language.js
   (affiliate.js/admin.js absolute imports — those files are not
   SW-owned), so each was cached a second time beside its
   precached /market-assets/nook-v111/… twin (506,814 B dup).
   An unversioned single-segment market asset now canonicalises
   to the versioned path: one cache entry, and the network fetch
   below goes to the versioned URL too, so a Cloudflare-stale
   unversioned copy can never overwrite the fresh twin.
   CACHE_VERSION deliberately NOT bumped (Loop 43 order —
   coordinator bumps once for the whole loop). */
const UNVERSIONED_ASSET = /^\/market-assets\/([A-Za-z0-9_.-]+\.(?:js|css|woff2))$/;
function canonicalShellKey(request) {
  const url = new URL(request.url);
  const unversioned = url.pathname.match(UNVERSIONED_ASSET);
  if (unversioned) {
    url.pathname = `/market-assets/${CACHE_VERSION}/${unversioned[1]}`;
    url.search = "";
    return url.href;
  }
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
  /* Loop 43 (E8 P3-2): shed unversioned market-asset copies an
     earlier worker stored beside the versioned twin. A sole
     unversioned copy is moved to the canonical key, never
     dropped — offline standalone pages may still need it. */
  for (const key of keys) {
    const url = new URL(key.url);
    const unversioned = url.pathname.match(UNVERSIONED_ASSET);
    if (!unversioned) continue;
    const canonical = new URL(key.url);
    canonical.pathname = `/market-assets/${CACHE_VERSION}/${unversioned[1]}`;
    canonical.search = "";
    if (!hrefs.has(canonical.href)) {
      const copy = await cache.match(key);
      if (copy) await cache.put(canonical.href, copy);
    }
    await cache.delete(key);
  }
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
        /^\/market-assets\/nook-v\d+\/(?:seller\.js|seller-landing\.css|help\.js|contact\.js)$/.test(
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

/* Stale-while-revalidate: serve the cached copy at once, refresh it in
   the background for next time. Only ever used for shell files and
   product images — never for API JSON. */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  /* Loop 43 (E8 P3-2): match AND fetch under the canonical key.
     An unversioned market-asset request hits the precached
     versioned entry, and its revalidation fetches the versioned
     URL (immutable, Cloudflare-fresh) instead of the unversioned
     one a CDN may hold stale — falling back to the original URL
     only if the versioned fetch itself fails. Image-cache
     requests keep their exact key (canonicalShellKey is a
     no-op for /uploads/* and /market-assets/products/*). */
  const shellKey =
    cacheName === SHELL_CACHE ? canonicalShellKey(request) : request;
  const cached = await cache.match(shellKey, { ignoreSearch: true });
  const networkFetch =
    typeof shellKey === "string" && shellKey !== request.url
      ? fetch(shellKey).catch(() => fetch(request))
      : fetch(request);
  const network = networkFetch
    .then((response) => {
      /* Loop 30: only a full 200 may enter the cache — cache.put
         rejects a 206 partial response (unhandled rejection) and
         a stored slice would poison later full-body matches. */
      if (response && response.status === 200) {
        if (cacheName === IMAGE_CACHE) {
          /* Clone synchronously, store/trim in the background —
             the page never waits on cache bookkeeping. */
          cacheImageResponse(cache, request, response.clone()).catch(
            () => {},
          );
        } else {
          /* Loop 29 (E8 P3-1): store under the canonical
             path-only key, never a second query-carrying copy. */
          cache.put(canonicalShellKey(request), response.clone());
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

/* Council Loop 43 (E8 P3-1): standalone shells (affiliate /
   admin / legal / wholesale) are NOT precached — admin+affiliate
   surface stays out of every buyer install by design (E8 PASS),
   and the 5 legal pages are ~250 KB. But an offline navigation
   to one must never render the home shell under its URL (the
   old fallback did exactly that). Instead: a standalone page
   actually visited online is runtime-cached under its pathname
   (navigation handler below) and served back exactly; one never
   visited gets an honest bilingual offline page that says the
   page was not saved — no wrong page, no fake data. The URL is
   never reflected into the page (no path echo to escape). */
const STANDALONE_SHELLS = new Set([
  "/affiliate.html",
  "/admin.html",
  "/privacy.html",
  "/terms.html",
  "/seller-terms.html",
  "/shipping.html",
  "/accessibility.html",
  "/404.html",
]);
function isStandaloneShell(pathname) {
  return (
    STANDALONE_SHELLS.has(pathname) || /^\/w\/[\w-]+\.html$/.test(pathname)
  );
}
const OFFLINE_PAGE =
  '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  "<title>Offline — Nook Market · অফলাইন — নুক মার্কেট</title>" +
  "<style>body{margin:0;font:16px/1.55 system-ui,sans-serif;color:#1f2937;background:#fff}" +
  "main{max-width:34rem;margin:12vh auto;padding:0 20px;text-align:center}" +
  "h1{font-size:1.5rem;margin:0 0 12px}p{margin:8px 0}" +
  "button,a.btn{display:inline-block;margin:14px 6px 0;background:#f45116;color:#fff;border:0;" +
  "border-radius:8px;padding:10px 18px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}" +
  "a.btn{background:#1f2937}</style></head><body><main>" +
  "<h1>Connection lost</h1>" +
  "<p>This page was not saved on this device, so it can't open without a connection. " +
  "Reconnect and try again — nothing here is live data.</p>" +
  '<p lang="bn">সংযোগ বিচ্ছিন্ন। এই পেজটি এই ডিভাইসে সংরক্ষিত নেই, তাই সংযোগ ছাড়া এটি খুলবে না। ' +
  "আবার সংযোগ করে চেষ্টা করুন — এখানে কোনো লাইভ তথ্য নেই।</p>" +
  '<button type="button" onclick="location.reload()">Reload / আবার চেষ্টা</button>' +
  '<a class="btn" href="/">Saved home / সংরক্ষিত হোম</a>' +
  "<script>addEventListener('online',function(){location.reload()})</" +
  "script></main></body></html>";

async function offlineShellResponse(url) {
  /* Council Loop 36 (E8 P3): /commerce.html is precached but
     was never used as the offline fallback — every offline
     navigation got the cached "/" home shell, so a commerce
     deep link (PDP/cart/checkout) opened the wrong page
     offline. Serve the precached commerce shell for
     /commerce.html navigations (its JS reads the live query,
     so ?view=… still routes correctly).
     Loop 43 (E8 P3-1) extends the same rule to every route:
     exact cached standalone shell if visited, commerce shell
     for commerce, home shell ONLY for "/" (or /index.html),
     and the honest offline page for anything else unvisited —
     never the home page under a wrong URL. A cache-evicted
     commerce/home shell also lands on the offline page. */
  const pathname = url ? url.pathname : "/";
  let cached = null;
  if (isStandaloneShell(pathname)) {
    cached = await caches.match(pathname, { ignoreSearch: true });
  } else if (pathname === "/commerce.html") {
    cached = await caches.match("/commerce.html", { ignoreSearch: true });
  } else if (pathname === "/" || pathname === "/index.html") {
    cached = await caches.match("/", { ignoreSearch: true });
  }
  if (!cached) {
    return new Response(OFFLINE_PAGE, {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  try {
    const html = await cached.clone().text();
    if (!html.includes("</body>")) return cached;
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
          /* Loop 43 (E8 P3-1): a standalone shell actually
             visited is stored under its pathname so an offline
             revisit serves that exact page (gate/legal text —
             API JSON stays network-only, so no account data is
             ever in this copy). Query variants (?tab=, ?lang=)
             share the pathname key; the latest visit wins.
             Unvisited standalone pages are still never
             precached — they get the honest offline page. */
          if (response && response.ok && isStandaloneShell(url.pathname)) {
            const copy = response.clone();
            caches
              .open(SHELL_CACHE)
              .then((cache) => cache.put(url.pathname, copy))
              .catch(() => {});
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
