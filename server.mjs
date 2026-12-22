import { createServer, request as httpRequest } from "node:http";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { isIP, connect as netConnect } from "node:net";

const root = fileURLToPath(new URL("./public/", import.meta.url));
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};
// Types worth gzipping: already-compressed formats (webp, woff2, png,
// jpg, avif, gif, mp4, ico) are deliberately excluded — gzipping them
// costs CPU and can make the response larger.
const compressible = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "text/plain",
  "application/json",
  "application/xml",
  "application/manifest+json",
  "image/svg+xml",
]);
const GZIP_MIN_BYTES = 1024;
// Council Loop 28 (E7 P3): If-None-Match uses WEAK comparison
// (RFC 9110 §13.1.2): `W/"x"` matches `"x"`, a comma list matches
// if any entry does, and `*` matches any current representation.
// The static path only did exact-string matching, so a weak
// validator (exactly what some caches/proxies re-send) got a full
// 200 re-download instead of a 304.
function ifNoneMatchMatches(header, etag) {
  if (!header || !etag) return false;
  const stripWeak = (tag) => tag.trim().replace(/^W\//i, "");
  const current = stripWeak(etag);
  return header
    .split(",")
    .some((tag) => tag.trim() === "*" || stripWeak(tag) === current);
}
// Council Loop 28 (E7 P3): a strong ETag must change when the
// representation data changes, so the gzipped variant cannot share
// the identity ETag. Mint `"<inner>-gz"` for the gzip variant
// (weakness, if any, is preserved); identity keeps the base tag.
function variantEtag(etag, gzipped) {
  if (!etag || !gzipped) return etag;
  const match = etag.match(/^(W\/)?"(.*)"$/);
  return match ? `${match[1] ?? ""}"${match[2]}-gz"` : etag;
}
// Council Loop 28 (E7 P2): merge Vary values instead of replacing
// them — the proxy's own `Accept-Encoding` used to clobber the
// backend's `Origin, Access-Control-Request-Method, …`, so shared
// caches could not key CORS variants correctly.
function mergeVary(existing, additions) {
  const seen = new Set();
  const parts = [];
  for (const value of [existing, ...additions]) {
    if (!value) continue;
    for (const part of String(value).split(",")) {
      const name = part.trim();
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      parts.push(name);
    }
  }
  return parts.length ? parts.join(", ") : null;
}
// Council Loop 28 (E7 P2/P3): response headers the backend owns
// and the proxy must pass through verbatim — CORS allow-* (the
// backend's allowlist decides; an evil Origin simply gets no
// allow-origin back, exactly as direct) and its security headers
// (CSP `default-src 'none'; sandbox`, X-Frame-Options DENY),
// which the proxy used to drop / downgrade to SAMEORIGIN.
const PROXY_PASSTHROUGH_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-allow-credentials",
  "access-control-max-age",
  "access-control-expose-headers",
  "content-security-policy",
  "x-frame-options",
  // Council Loop 32 (E7 P3-1): backend PP/COOP were stripped by
  // this whitelist, so the public port never saw them.
  "permissions-policy",
  "cross-origin-opener-policy",
];
function passThroughProxyHeaders(upstream, headers) {
  for (const name of PROXY_PASSTHROUGH_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) {
      // Canonical casing for the two that override baseHeaders.
      const key =
        name === "content-security-policy"
          ? "Content-Security-Policy"
          : name === "x-frame-options"
            ? "X-Frame-Options"
            : name === "permissions-policy"
              ? "Permissions-Policy"
              : name === "cross-origin-opener-policy"
                ? "Cross-Origin-Opener-Policy"
                : name;
      headers[key] = value;
    }
  }
}
// Loop 28 round 2 (E7 P3-3): the backend stamps
// `Cache-Control: no-store` on auth / seller-register / any
// authorized response, but this proxy hardcoded `no-cache`
// (storable, revalidate-only), silently downgrading it via :3000.
// Forward the upstream value verbatim when — and only when — it
// carries the `no-store` directive; every other upstream value
// keeps the proxy's existing policy, so public catalogue reads
// stay `no-cache` + ETag exactly as before.
function upstreamNoStoreCacheControl(upstream) {
  const value = upstream.headers.get("cache-control");
  if (!value) return null;
  const hasNoStore = value
    .split(",")
    .some(
      (directive) =>
        directive.trim().toLowerCase().split("=")[0].trim() === "no-store",
    );
  return hasNoStore ? value : null;
}
// Fix-wave 2: upload filenames are server-minted UUIDs and the
// backend stamps them `public, max-age=31536000, immutable`
// (uploads.rs serve_upload). The /uploads proxy used to overwrite
// that with its own hour-long policy, so repeat views revalidated
// full-size originals. Forward an upstream `immutable` value
// verbatim (uploads only — callers elsewhere keep their policy).
function upstreamImmutableCacheControl(upstream) {
  const value = upstream.headers.get("cache-control");
  if (!value) return null;
  const hasImmutable = value
    .split(",")
    .some(
      (directive) =>
        directive.trim().toLowerCase().split("=")[0].trim() === "immutable",
    );
  return hasImmutable ? value : null;
}
// Council Loop 39 round 2 (BE residual): the backend answers all
// six probe spellings with JSON + `Cache-Control: no-store`, but
// this proxy only forwarded exact `/health`, so `/health/`,
// `/healthz`, `/ready`, `/ready/` and `/readyz` fell through to
// the HTML 404 on the public port. One exact-match set, shared by
// the router and the no-store/ETag guards below: no prefix or
// case variants, so every other path keeps its current verdict.
const PROBE_PATHS = new Set([
  "/health",
  "/health/",
  "/healthz",
  "/ready",
  "/ready/",
  "/readyz",
]);
const isProbePath = (candidate) =>
  PROBE_PATHS.has((candidate ?? "").split("?")[0]);
// Same policy for responses this proxy generates itself on the API
// path (413/401/429 rejects, 502 backend-down, `//api` 404), which
// never reach the backend to be stamped: mirror backend
// `needs_no_store` (main.rs) exactly — Authorization present, or
// `/api/v1/auth[/…]`, or `/api/v1/seller/register`. Leading slashes
// are collapsed so the `//api/…` form classifies the same. Loop 39
// round 2: probe paths join the set, so a proxy-generated 502 /
// reject for a probe is `no-store` like the backend's own probe
// responses, never heuristically cacheable.
function isNoStoreApiRequest(request, target) {
  if (request.headers.authorization) return true;
  const path = (target ?? "").split("?")[0].replace(/^\/+/, "/");
  return (
    isProbePath(path) ||
    path === "/api/v1/auth" ||
    path.startsWith("/api/v1/auth/") ||
    path === "/api/v1/seller/register"
  );
}
const proxyApiCacheControl = (request, target) =>
  isNoStoreApiRequest(request, target) ? "no-store" : "no-cache";
// Council Loop 38 (S1, E7 P3): the handler decodes the pathname
// once for classification/static serving, and the proxy used to
// forward that DECODED path verbatim — so %23 became a real '#'
// (fetch dropped it and the real query as a fragment:
// /api/v1/products%23x?per_page=1 silently widened to the
// per_page=20 default) and %3F became a real '?' (inventing a
// query). Re-encode each decoded segment before forwarding:
// '#'/'?'/'%'/space/unicode in an id or slug reach the backend
// as data (%23/%3F/…), the real query (url.search, still raw)
// is preserved, and ordinary encoded ids/slugs round-trip to
// the same backend route. A decoded '/' (from %2f) stays a
// separator, exactly as before this fix.
function encodeProxyPath(path) {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}
// Council Loop 26 (E8 P3): proper Accept-Encoding parsing — an
// explicit `gzip;q=0` refusal must win over `*`, and a bare
// substring match would also fire on e.g. `xgzip`.
function acceptsGzip(request) {
  const header = request.headers["accept-encoding"];
  if (!header) return false;
  let star = false;
  for (const part of header.split(",")) {
    const [token, ...params] = part.split(";");
    const name = token.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key.trim().toLowerCase() === "q") q = Number(value);
    }
    if (name === "gzip") return q > 0;
    if (name === "*") star = q > 0;
  }
  return star;
}
// Council Loop 26 (E8 P3): gzipSync ran per request with no cache —
// suite.js/store-language.js/seller.js/market.css each blocked the
// event loop ~94-105 ms on this CPU, serializing cold page loads
// and queueing API proxying behind them. Cache the gzipped body
// keyed by file path + mtime + size (+ asset version for rewritten
// HTML, whose bytes depend on it), so a changed file misses and
// re-compresses exactly once. LRU-bounded by entries and bytes.
const GZIP_CACHE_MAX_ENTRIES = 64;
const GZIP_CACHE_MAX_BYTES = 32 * 1024 * 1024;
// LRU-bounded gzip cache factory (entries + total gzipped bytes).
// Static files and API payloads get separate caches so API churn
// (many query variants) cannot evict the shell assets, and vice versa.
function makeGzipCache(maxEntries, maxBytes) {
  const cache = new Map();
  let cacheBytes = 0;
  return async function cachedGzip(key, loadBody) {
    const hit = cache.get(key);
    if (hit) {
      // Refresh recency: Map iteration order is insertion order.
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const gzipped = gzipSync(await loadBody());
    if (gzipped.length <= maxBytes) {
      cache.set(key, gzipped);
      cacheBytes += gzipped.length;
      while (cache.size > maxEntries || cacheBytes > maxBytes) {
        const oldestKey = cache.keys().next().value;
        cacheBytes -= cache.get(oldestKey).length;
        cache.delete(oldestKey);
      }
    }
    return gzipped;
  };
}
const cachedGzip = makeGzipCache(GZIP_CACHE_MAX_ENTRIES, GZIP_CACHE_MAX_BYTES);
// Council Loop 27 (E8 P3): the API path still ran uncached gzipSync
// per request (products?per_page=100 68,296 -> 12,353 B, departments
// 53,043 -> 10,759 B, identical bytes on repeat), blocking the single
// FE event loop. Cache API gzip separately, bounded tighter: catalog
// responses repeat verbatim, so a handful of entries covers the hot
// paths; 32 x ~12 KiB typical, hard-capped at 16 MiB.
const API_GZIP_CACHE_MAX_ENTRIES = 32;
const API_GZIP_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const cachedApiGzip = makeGzipCache(
  API_GZIP_CACHE_MAX_ENTRIES,
  API_GZIP_CACHE_MAX_BYTES,
);
// HTML/XML/TXT change most often and are tiny; revalidate every load.
// JS/CSS are the app itself — a stale copy strands the whole site on a
// blank page (P0-RENDER 2026-11-30), so they are never cached either.
// Images/fonts may be cached for an hour — ETag + must-revalidate keep
// them fresh after that.
function cacheControl(type, versioned = false) {
  // Council Loop 28 (E8 P3): /market-assets/nook-v<N>/… URLs are
  // content-versioned by CACHE_VERSION (a bump changes the URL),
  // so they are immutable — `no-cache` forced a conditional
  // request on every SW-less/revalidating load for bytes that can
  // never change at that URL.
  if (versioned) return "public, max-age=31536000, immutable";
  return type.startsWith("text/html") ||
    type.startsWith("application/xml") ||
    type.startsWith("text/plain") ||
    type.startsWith("text/javascript") ||
    type.startsWith("text/css")
    ? "no-cache"
    : "public, max-age=3600, must-revalidate";
}
// Account-fix 2026-12-09: asset cache-busting. Cloudflare overrides
// the origin `no-cache` on JS/CSS/sw.js with `max-age=14400` (4h), so
// a browser can run pre-fix JS for hours after a deploy — that is
// what broke account creation for the owner while a fresh browser
// worked. HTML stays no-cache/dynamic, so every HTML response now
// rewrites /market-assets/*.js|css references to a versioned URL
// tied to the service worker's CACHE_VERSION:
//   /market-assets/nook-v85/auth.js
// The version is a PATH segment: the already-installed old service
// worker matches its shell cache with `ignoreSearch: true`, so a
// query-only change would still be served the old cached file; a
// new path misses that cache and the Cloudflare cache alike.
// Council Loop 26 (E8 P2): the old `?v=<version>` query suffix is
// gone. It split module identity three ways — src= tag
// (…/api.js?v=nook-v89), relative imports inside versioned modules
// (…/api.js, query dropped by relative resolution), and inline
// HTML imports (unversioned /market-assets/api.js, never rewritten
// at all) — so api.js/store-language.js loaded as duplicate module
// instances with duplicate downloads. Path-only versioning makes
// src/href, inline, and relative references byte-identical URLs:
// one module instance, and the path segment alone still defeats
// the ignoreSearch shell match + Cloudflare cache (the SW shell
// list's ?v= entries still match via ignoreSearch). Bump
// CACHE_VERSION in public/sw.js on any shell change (existing
// rule) and the URLs roll automatically — this reads the version
// from sw.js, cached by its mtime.
let assetVersionCache = { mtimeMs: -1, version: "nook-v0" };
async function assetVersion() {
  try {
    const info = await stat(resolve(root, "sw.js"));
    if (info.mtimeMs !== assetVersionCache.mtimeMs) {
      const sw = await readFile(resolve(root, "sw.js"), "utf8");
      const match = sw.match(/CACHE_VERSION\s*=\s*"(nook-v\d+)"/);
      assetVersionCache = {
        mtimeMs: info.mtimeMs,
        version: match ? match[1] : "nook-v0",
      };
    }
  } catch {
    /* Keep the last known version; unversioned assets still serve. */
  }
  return assetVersionCache.version;
}
function versionAssetRefs(html, version) {
  // src=/href= attributes plus inline module specifiers
  // (Loop 26 E8 P2: `from "…"`, bare `import "…"`, dynamic
  // `import("…")`, single or double quotes). Already-versioned
  // paths don't match — the filename must follow /market-assets/
  // directly — so the rewrite is idempotent.
  return html
    .replace(
      /((?:src|href)=")\/market-assets\/([A-Za-z0-9_.-]+\.(?:js|css))(?:\?[^"]*)?(")/g,
      `$1/market-assets/${version}/$2$3`,
    )
    .replace(
      /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])\/market-assets\/([A-Za-z0-9_.-]+\.js)(?:\?[^"']*)?\2/g,
      `$1$2/market-assets/${version}/$3$2`,
    );
}
// Strip the version segment back off when resolving to disk:
// /market-assets/nook-v85/auth.js -> public/market-assets/auth.js.
// Any nook-v<N> is accepted so a page cached across a bump still
// loads its (matching) assets instead of 404ing.
function unversionAssetPath(path) {
  return path.replace(
    /^\/market-assets\/nook-v\d+\/([A-Za-z0-9_.-]+)$/,
    "/market-assets/$1",
  );
}
// Council Loop 30 (fix-server): single-range support for static
// files and proxied uploads. Range was ignored entirely, so media
// seeks / resumable downloads always re-downloaded the whole body
// (200) and an unsatisfiable range never got its 416. Grammar is
// RFC 9110 §14.1.2: `bytes=start-end`, `bytes=start-`, and the
// suffix form `bytes=-N`. A multi-range or malformed header is
// ignored (the RFC allows ignoring Range; a multipart/byteranges
// body is not worth the complexity for these assets), an explicit
// end before the start is invalid and likewise ignored, and a
// syntactically valid range that cannot overlap the representation
// (start at/past EOF, suffix 0, any range on an empty body) is
// unsatisfiable -> 416 with `Content-Range: bytes */<size>`.
// Numbers with >15 digits collapse to Infinity: as a start that is
// past any real EOF, as an end/suffix it clamps to the whole body.
function parseRangeHeader(header, size) {
  if (typeof header !== "string") return null;
  const match = header.trim().match(/^bytes=(.+)$/i);
  if (!match) return null;
  const specs = match[1].split(",");
  if (specs.length !== 1) return null; // multi-range: ignore Range
  const spec = specs[0].trim().match(/^(\d*)-(\d*)$/);
  if (!spec || (spec[1] === "" && spec[2] === "")) return null;
  const num = (digits) => (digits.length > 15 ? Infinity : Number(digits));
  if (spec[1] === "") {
    const suffix = num(spec[2]);
    if (suffix === 0 || size === 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = num(spec[1]);
  let end = size - 1;
  if (spec[2] !== "") {
    end = num(spec[2]);
    if (end < start) return null; // invalid range: ignore Range
  }
  if (start >= size) return { unsatisfiable: true };
  return { start, end: Math.min(end, size - 1) };
}
// If-Range (RFC 9110 §13.1.5): the range applies only if the
// validator still matches — strong ETag comparison (a weak tag
// never matches) or a Last-Modified date at/after the
// representation's mtime (second precision). A stale validator
// means "send the whole current body" (200), never a slice of a
// different representation stitched onto the client's old copy.
function ifRangeMatches(header, etag, lastModifiedMs) {
  if (!header) return true;
  const value = String(header).trim();
  if (value.startsWith('"') || /^W\//i.test(value)) {
    return Boolean(etag) && !/^W\//i.test(value) && value === etag;
  }
  const dateMs = Date.parse(value);
  return (
    Number.isFinite(dateMs) &&
    Number.isFinite(lastModifiedMs) &&
    Math.floor(lastModifiedMs / 1000) <= Math.floor(dateMs / 1000)
  );
}
function rangeForRequest(request, size, etag, lastModifiedMs) {
  if (!request.headers.range) return null;
  if (
    !ifRangeMatches(request.headers["if-range"], etag, lastModifiedMs)
  ) {
    return null;
  }
  return parseRangeHeader(request.headers.range, size);
}
// Shared 200/206/416 sender for in-memory bodies (robots/sitemap).
// The static-file path streams instead and the upload proxy has
// its own upstream headers, so those two apply the same
// parseRangeHeader verdict inline.
function sendBufferWithRange(
  request,
  response,
  body,
  headers,
  etag,
  lastModifiedMs,
) {
  const range = rangeForRequest(request, body.length, etag, lastModifiedMs);
  const out = { ...headers, "Accept-Ranges": "bytes" };
  if (range?.unsatisfiable) {
    const text = "Range not satisfiable";
    response.writeHead(416, {
      ...out,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Range": `bytes */${body.length}`,
      "Content-Length": Buffer.byteLength(text),
    });
    if (request.method === "HEAD") response.end();
    else response.end(text);
    return;
  }
  if (range) {
    const slice = body.subarray(range.start, range.end + 1);
    response.writeHead(206, {
      ...out,
      "Content-Range": `bytes ${range.start}-${range.end}/${body.length}`,
      "Content-Length": slice.length,
    });
    if (request.method === "HEAD") response.end();
    else response.end(slice);
    return;
  }
  response.writeHead(200, { ...out, "Content-Length": body.length });
  if (request.method === "HEAD") response.end();
  else response.end(body);
}
const baseHeaders = {
  "X-Content-Type-Options": "nosniff",
  // 2026-11-29 audit: no framing — the shop must not be iframed by
  // another site (clickjacking). SAMEORIGIN: no same-origin framing is
  // used today, DENY would be equally safe; SAMEORIGIN is the
  // conservative choice if an embed is ever added deliberately.
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // Council Loop 32 (E7 P3-1): static documents had no PP/COOP at
  // all (COOP only matters on documents). camera=(self), NOT
  // camera=(): search-by-image needs same-origin camera/file
  // capture. geolocation=(self), NOT geolocation=(): rider live
  // tracking (rider.js watchPosition) and buyer track map need
  // same-origin GPS; geolocation=() silently blocks it (2026-12-20).
  // Proxied API/upload responses override both via
  // passThroughProxyHeaders with the backend's stricter values.
  "Permissions-Policy":
    "camera=(self), microphone=(), geolocation=(self), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  // Batch C CSP safe subset: a REPORT-ONLY strict policy (no
  // 'unsafe-inline') alongside the enforcing HTML_CSP below. It
  // never blocks anything; violations surface in the console so
  // the inline-script/handler inventory can be burned down
  // before enforcement. Remainder (not done, needs bundling or
  // per-response nonces across every HTML serve path + moving
  // seller.js/chat-admin.js inline onclick handlers and inline
  // <style>/style attributes): enforcing script-src/style-src
  // without 'unsafe-inline', and narrowing img-src https:.
  "Content-Security-Policy-Report-Only":
    "default-src 'self'; script-src 'self'; style-src 'self'; " +
    "img-src 'self' data: blob:; media-src 'self' blob:; " +
    "font-src 'self' data:; connect-src 'self'; object-src 'none'; " +
    "base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
  // Logical scan 2026-12-14: HSTS (public site is HTTPS-only via tunnel).
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};
// Council Loop 30 (fix-server): a static CSP that is safe for this
// app as built. The pages run inline head scripts, inline styles /
// style attributes, and inline onclick handlers (seller.js), and
// the printable invoice is an inline-script document written into
// a blob/about:blank window inheriting this policy — so
// script/style must keep 'unsafe-inline' until the frontend is
// bundled with nonces/hashes. Everything else can still be locked
// down: subresources are same-origin only (API_BASE is "", fonts /
// CSS / JS / manifest / SW are /market-assets + /sw.js), except
// images/media, which may be seller-supplied remote https URLs
// (photoUrl) or data:/blob: previews (store logo, KYC video).
// object-src 'none' + base-uri/form-action 'self' block plugin,
// <base> hijack, and form-exfiltration injection; frame-ancestors
// 'self' matches X-Frame-Options SAMEORIGIN above. Deliberately
// no upgrade-insecure-requests: local dev is plain http.
// Non-HTML static files get the sandbox policy: it is ignored for
// subresource loads, but a directly-navigated SVG/XML/JS file can
// then never run script in this origin. sw.js is the exception —
// a CSP on a service-worker script governs the worker itself, and
// `default-src 'none'; sandbox` would break its shell/image
// fetches; it only ever fetches same-origin, so 'self' it is.
// API/upload responses keep the backend's own CSP via
// passThroughProxyHeaders — these constants are static-only.
const HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; " +
  "media-src 'self' blob: https:; font-src 'self' data:; " +
  "connect-src 'self'; worker-src 'self'; manifest-src 'self'; " +
  "frame-src 'self' blob:; object-src 'none'; base-uri 'self'; " +
  "form-action 'self'; frame-ancestors 'self'";
const STATIC_CSP = "default-src 'none'; sandbox";
function staticCsp(servedPath, type) {
  if (type.startsWith("text/html")) return HTML_CSP;
  if (servedPath === "/sw.js") return "default-src 'self'";
  return STATIC_CSP;
}
const port = Number(process.env.PORT ?? 3000);
// Seller-uploaded images live on the BACKEND (backend/uploads/, served
// at GET /uploads/<file> there) while product pages render
// "/uploads/<uuid>.webp" against the FRONTEND origin — a static-only
// frontend 404s every seller image. Proxy /uploads/* to the backend
// (BACKEND_URL, default http://localhost:3001) instead of serving
// them from ./public/. Only safe filenames reach the backend (the
// backend re-validates them too); anything else is a 404 here.
const backendUrl = (process.env.BACKEND_URL ?? "http://localhost:3001").replace(
  /\/+$/,
  "",
);
// Scan 2026-12-18 (Node/Ops): structured one-line logs (method +
// pathname only — never query, headers, bodies or secrets, so a
// token in a query string can never reach the log), a hard
// upstream timeout with client-disconnect propagation, and
// hop-by-hop header stripping for the proxy.
function logEvent(level, event, fields = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);
// Strip hop-by-hop headers from an outbound header object (keys
// lowercase, as node delivers them), including every header the
// client's own Connection header nominates (RFC 9110 §7.6.1) —
// e.g. `Connection: X-Foo` must not let X-Foo reach the backend.
function stripHopByHopHeaders(headers) {
  const nominated = String(headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  for (const name of [...HOP_BY_HOP_HEADERS, ...nominated]) {
    delete headers[name];
  }
  return headers;
}
// AbortSignal that fires on upstream timeout OR when the client
// disconnects before the response finished, so a hung backend
// can never park sockets and a gone client stops upstream work.
// `state.timedOut` distinguishes 504 from a client abort (silent).
function upstreamSignal(request, response, timeoutMs) {
  const controller = new AbortController();
  const state = { timedOut: false, clientGone: false };
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort(new Error("upstream timeout"));
  }, timeoutMs);
  timer.unref?.();
  const onClose = () => {
    if (!response.writableEnded) {
      state.clientGone = true;
      controller.abort(new Error("client disconnected"));
    }
  };
  response.once("close", onClose);
  return {
    signal: controller.signal,
    state,
    cleanup() {
      clearTimeout(timer);
      response.removeListener("close", onClose);
    },
  };
}
function proxyTimeoutMs(method, target) {
  const kind = uploadRouteKind(method, target);
  if (kind === "kyc") return 180_000;
  if (kind === "image") return 90_000;
  if (method === "POST" && target.split("?")[0] === "/api/v1/seller/products/bulk") {
    return 60_000;
  }
  return 30_000;
}
// Loop 29 round 2 (E7 P2-1, frontend half): who may speak for the
// real client IP via `CF-Connecting-IP` / `X-Forwarded-For`?
//
// The backend already gates those headers behind its own
// TRUST_PROXY, but this proxy used to forward the client's copies
// untouched and append the TCP peer to XFF. That left a hole in
// the chain: this server listens on loopback, so cloudflared
// arrives from 127.0.0.1 — but so does ANY other local route to
// :3000 (a second/non-Cloudflare tunnel, a port-forward, a local
// process). "Peer is loopback + CF headers present" is therefore
// forgeable by direct local ingress: rotating CF-Connecting-IP
// minted a fresh backend rate-limit / auth-lockout bucket per
// request, because only the Cloudflare edge overwrites that
// header and a direct caller never passes the edge.
//
// Design (mirrors backend/src/config.rs TrustProxy): the
// client-supplied CF-Connecting-IP / X-Forwarded-For are forwarded
// ONLY when BOTH hold —
//   1. TRUST_PROXY is set in THIS process's launch env to a value
//      naming the peer (`loopback`, an IP, or a CIDR list; the
//      boolean spellings 1/true/yes/on mean `loopback`), and
//   2. the TCP peer is a loopback address.
// Otherwise they are stripped/overwritten: CF-Connecting-IP is
// deleted and X-Forwarded-For is replaced with the bare TCP peer,
// so a direct spoof lands in the peer's own bucket, never a fresh
// one. Unset/empty/off/false/0/none/no trusts nobody (safe
// default); an unparseable value also trusts nobody and logs —
// a typo must fail closed, never silently widen trust.
//
// Production (browser → Cloudflare edge → cloudflared → :3000 →
// backend :3001) MUST launch this frontend with
// TRUST_PROXY=loopback, exactly like the backend, or every tunnel
// client collapses into the single 127.0.0.1 bucket. Setting it
// is the operator's assertion that cloudflared is the sole
// ingress to :3000 — with it set, a direct local caller can still
// forge the headers (nothing at this layer can distinguish
// cloudflared from another loopback peer), so :3000 must stay
// unreachable except through the tunnel: no LAN exposure, no
// port-forward, no second tunnel.
function normalizeIp(raw) {
  if (typeof raw !== "string") return null;
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  ip = ip.split("%")[0]; // drop any zone id
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  return isIP(ip) ? ip : null;
}
function ipToBigInt(ip) {
  if (ip.includes(".")) {
    return ip
      .split(".")
      .reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n);
  }
  const [head, tail] = ip.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const parts = [
    ...headParts,
    ...Array(8 - headParts.length - tailParts.length).fill("0"),
    ...tailParts,
  ];
  return parts.reduce(
    (acc, part) => (acc << 16n) | BigInt(parseInt(part || "0", 16)),
    0n,
  );
}
const isLoopbackIp = (ip) =>
  ip === "::1" || (ip.includes(".") && ip.split(".")[0] === "127");
function parseTrustProxy(raw) {
  const tokens = (raw ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  const off = ["off", "false", "0", "none", "no"];
  if (!tokens.length || (tokens.length === 1 && off.includes(tokens[0]))) {
    return { loopback: false, nets: [], describe: "none" };
  }
  let loopback = false;
  const nets = [];
  for (const token of tokens) {
    if (off.includes(token)) return null; // mixed off + trust: invalid
    if (["loopback", "1", "true", "yes", "on"].includes(token)) {
      loopback = true;
      continue;
    }
    const [ipPart, prefixPart, ...rest] = token.split("/");
    const ip = rest.length ? null : normalizeIp(ipPart);
    const bits = ip?.includes(".") ? 32 : 128;
    const prefix =
      prefixPart === undefined ? bits : Number(prefixPart);
    if (
      !ip ||
      !Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > bits ||
      (prefixPart !== undefined && !/^\d+$/.test(prefixPart))
    ) {
      return null;
    }
    nets.push({ value: ipToBigInt(ip), bits, prefix, label: token });
  }
  return {
    loopback,
    nets,
    describe: [
      ...(loopback ? ["loopback"] : []),
      ...nets.map((net) => net.label),
    ].join(","),
  };
}
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY) ?? {
  loopback: false,
  nets: [],
  describe: "none (invalid TRUST_PROXY — trusting nobody)",
};
if (trustProxy.describe.startsWith("none (invalid")) {
  console.error(
    "WARNING: invalid TRUST_PROXY value — forwarded client-IP headers will be stripped (trusting nobody). Use TRUST_PROXY=loopback behind the Cloudflare tunnel.",
  );
}
// Council Loop 37 (S1, E7 P1): an FE launched WITHOUT TRUST_PROXY
// (outside the watchdog) silently collapsed every tunnel visitor
// into the single 127.0.0.1 rate-limit/auth-lockout bucket —
// nothing in the log said so. Unset/empty now warns loudly at
// startup. An explicit off/false/0/none/no is a deliberate
// operator choice and stays quiet; a set value that trusts a
// peer needs no warning. Warn-only even when SITE_ORIGIN names a
// public origin: refusing to start would take the whole site
// down over a launch-env typo, which is worse than the shared
// bucket — but the banner says so in terms nobody can miss.
if (!(process.env.TRUST_PROXY ?? "").trim()) {
  const siteOriginRaw = (process.env.SITE_ORIGIN ?? "").trim();
  const publicOrigin =
    /^https:\/\/(?!localhost\b|127\.|\[::1\])/i.test(siteOriginRaw);
  console.error(
    [
      "==================================================================",
      "WARNING: TRUST_PROXY is UNSET — forwarded client-IP headers",
      "(CF-Connecting-IP / X-Forwarded-For) will be STRIPPED and every",
      "visitor will share ONE 127.0.0.1 rate-limit / auth-lockout bucket.",
      ...(publicOrigin
        ? [
            `SITE_ORIGIN=${siteOriginRaw} looks like production: this is`,
            "almost certainly a launch-env mistake, not a deliberate choice.",
          ]
        : []),
      "Behind the Cloudflare tunnel launch with TRUST_PROXY=loopback",
      "(the watchdog does). Set TRUST_PROXY=off to silence this warning",
      "for a deliberate direct/local-only run.",
      "==================================================================",
    ].join("\n"),
  );
}
function isTrustedProxyPeer(peerIp) {
  // Both conditions, always: env opt-in naming this peer AND a
  // loopback TCP peer. A named non-loopback net alone never
  // suffices at this layer (see design note above).
  if (!peerIp || !isLoopbackIp(peerIp)) return false;
  if (trustProxy.loopback) return true;
  const peerValue = ipToBigInt(peerIp);
  const peerBits = peerIp.includes(".") ? 32 : 128;
  return trustProxy.nets.some(
    (net) =>
      net.bits === peerBits &&
      peerValue >> BigInt(net.bits - net.prefix) ===
        net.value >> BigInt(net.bits - net.prefix),
  );
}
// Rewrite the forwarded-client-IP headers on an outbound proxy
// header set (keys are lowercase, as node delivers them). Trusted
// tunnel hop: keep a valid CF-Connecting-IP, preserve the XFF
// chain and append the TCP peer (the backend prefers CF, else
// walks XFF from the right past loopback hops). Anything else:
// delete CF-Connecting-IP and overwrite XFF with the bare peer,
// so the backend buckets the caller as itself. Alternate
// client-IP claims the backend does not consume (X-Real-IP,
// True-Client-IP, Forwarded) are always stripped so no future
// backend change can start trusting an unvetted copy.
function applyForwardedClientIp(request, headers) {
  const peerIp = normalizeIp(request.socket.remoteAddress);
  delete headers["x-real-ip"];
  delete headers["true-client-ip"];
  delete headers.forwarded;
  if (isTrustedProxyPeer(peerIp)) {
    const cfIp = normalizeIp(request.headers["cf-connecting-ip"]);
    if (cfIp) headers["cf-connecting-ip"] = cfIp;
    else delete headers["cf-connecting-ip"];
    const incomingXff = request.headers["x-forwarded-for"];
    headers["x-forwarded-for"] =
      typeof incomingXff === "string" && incomingXff.trim()
        ? `${incomingXff}, ${peerIp}`
        : peerIp;
  } else {
    delete headers["cf-connecting-ip"];
    if (peerIp) headers["x-forwarded-for"] = peerIp;
    else delete headers["x-forwarded-for"];
  }
  return headers;
}
const safeUploadName = (name) =>
  name.length > 0 &&
  name.length <= 64 &&
  !name.includes("..") &&
  /^[A-Za-z0-9._-]+$/.test(name);

async function proxyUpload(request, response, path) {
  const name = path.slice("/uploads/".length);
  if (!safeUploadName(name) || name.includes("/")) {
    await sendNotFound(request, response, null, path);
    return;
  }
  let upstream;
  let uploadBody = null;
  const gate = upstreamSignal(request, response, 30_000);
  try {
    const uploadHeaders = {
      ...(request.headers["if-none-match"]
        ? { "if-none-match": request.headers["if-none-match"] }
        : {}),
      ...(request.headers["if-modified-since"]
        ? { "if-modified-since": request.headers["if-modified-since"] }
        : {}),
      // Loop 28 (E7 P2): forward Origin so the backend's CORS
      // allowlist can answer at all — without it no
      // access-control-* ever came back for uploads, allowed
      // origin or not. The backend still decides; evil origins
      // get no allow-origin.
      ...(request.headers.origin ? { origin: request.headers.origin } : {}),
    };
    // Loop 29 round 2: same forwarded-client-IP gate as the API
    // proxy — uploads previously forwarded no client IP at all
    // (every tunnel client shared the loopback bucket here), and
    // must not start forwarding an unvetted one now.
    applyForwardedClientIp(request, uploadHeaders);
    // Loop 30 (fix-server): Range is applied locally below (the
    // body is already buffered here), so it is deliberately NOT
    // forwarded — the 206/416 verdict must not depend on backend
    // range support. A HEAD with Range needs the real size to
    // answer Content-Range, so it fetches GET upstream (safe,
    // loopback) and discards the body, mirroring proxyApi's HEAD.
    upstream = await fetch(`${backendUrl}/uploads/${encodeURIComponent(name)}`, {
      method:
        request.method === "HEAD" && request.headers.range
          ? "GET"
          : request.method,
      headers: uploadHeaders,
      signal: gate.signal,
    });
    // Read the body inside the same timeout/disconnect gate: a
    // backend that sends headers then stalls must not hang here.
    if (!(request.method === "HEAD" && !request.headers.range)) {
      uploadBody = Buffer.from(await upstream.arrayBuffer());
    }
  } catch {
    if (gate.state.clientGone || response.destroyed) return;
    const body = gate.state.timedOut ? "Backend timed out" : "Backend unavailable";
    response
      .writeHead(gate.state.timedOut ? 504 : 502, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-cache",
      })
      .end(body);
    return;
  } finally {
    gate.cleanup();
  }
  if (upstream.status === 404) {
    await sendNotFound(request, response, null, path);
    return;
  }
  const headers = {
    ...baseHeaders,
    // Loop 28 round 2: forward an upstream `no-store` verbatim
    // (see upstreamNoStoreCacheControl). Fix-wave 2: likewise
    // forward the backend's `immutable` upload policy verbatim —
    // never overwrite it with the hour-long fallback, which now
    // applies only when the backend sent neither. Authorization
    // is not forwarded upstream here, so an authorized request
    // is stamped `no-store` locally and never gets the public
    // immutable policy.
    "Cache-Control":
      upstreamNoStoreCacheControl(upstream) ??
      (request.headers.authorization
        ? "no-store"
        : upstreamImmutableCacheControl(upstream) ??
          "public, max-age=3600, must-revalidate"),
  };
  // Loop 28: don't invent Content-Type/Content-Length on a 304.
  const uploadContentType = upstream.headers.get("content-type");
  if (upstream.status !== 304 || uploadContentType) {
    headers["Content-Type"] = uploadContentType ?? "application/octet-stream";
  }
  // Loop 28: same CORS/CSP/XFO pass-through as the API proxy, and
  // keep the backend's Vary (Origin…) instead of dropping it.
  passThroughProxyHeaders(upstream, headers);
  // Council Loop 37 (S6, E8 P2): the backend Vary is
  // `origin, access-control-request-method,
  // access-control-request-headers` — the last two are
  // preflight-only headers that never appear on an actual
  // image GET, and `origin` keys the browser HTTP-cache entry
  // on a header the hero preload (no-cors, same-origin, no
  // Origin) and the later SW-mediated <img> fetch do not send
  // identically, splitting preload/img cache entries and
  // forcing a second full download. An upload body never
  // varies by any of them; the only Origin-dependent byte is
  // the ACAO echo itself. So: drop the preflight fields, and
  // keep `Vary: Origin` only when this response actually
  // carries ACAO (a cross-origin allowlisted read, where a
  // shared cache must not replay the echo to another origin).
  // Same-origin/no-Origin responses carry no ACAO and now no
  // Vary, so preload and img share one HTTP-cache entry.
  const uploadVary = mergeVary(
    headers["access-control-allow-origin"] ? "Origin" : null,
    [],
  );
  if (uploadVary) headers.Vary = uploadVary;
  const length = upstream.headers.get("content-length");
  if (length && upstream.status !== 304) headers["Content-Length"] = length;
  const etag = upstream.headers.get("etag");
  if (etag) headers.ETag = etag;
  // Loop 30: Last-Modified reaches the client (IMS / If-Range
  // revalidation was impossible via :3000 without it), and uploads
  // advertise the range support applied below.
  const uploadLastModified = upstream.headers.get("last-modified");
  if (uploadLastModified) headers["Last-Modified"] = uploadLastModified;
  if (upstream.status === 200) headers["Accept-Ranges"] = "bytes";
  if (request.method === "HEAD" && !request.headers.range) {
    response.writeHead(upstream.status, headers).end();
    return;
  }
  const body = uploadBody ?? Buffer.alloc(0);
  if (upstream.status === 200) {
    // Loop 30 (fix-server): slice the buffered upload for a valid
    // single range (206), answer 416 past EOF, and fall through
    // to the full 200 for malformed/multi-range or a stale
    // If-Range validator (see parseRangeHeader). ETag/CORS/CSP/
    // Cache-Control above describe the whole representation and
    // carry over unchanged; only Content-Range/Length move.
    const range = rangeForRequest(
      request,
      body.length,
      etag,
      uploadLastModified ? Date.parse(uploadLastModified) : NaN,
    );
    if (range?.unsatisfiable) {
      const text = "Range not satisfiable";
      response.writeHead(416, {
        ...headers,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Range": `bytes */${body.length}`,
        "Content-Length": Buffer.byteLength(text),
      });
      if (request.method === "HEAD") response.end();
      else response.end(text);
      return;
    }
    if (range) {
      const slice = body.subarray(range.start, range.end + 1);
      response.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${body.length}`,
        "Content-Length": slice.length,
      });
      if (request.method === "HEAD") response.end();
      else response.end(slice);
      return;
    }
  }
  if (!headers["Content-Length"] && upstream.status !== 304) {
    headers["Content-Length"] = body.length;
  }
  response.writeHead(upstream.status, headers);
  if (request.method === "HEAD") response.end();
  else response.end(body);
}

// Council Loop 16 (FE-4, E8 P2): proxyApi buffered every API body
// unbounded, so an unauthenticated client could stream an arbitrarily
// large body and force unbounded memory in this process before any
// backend cap applied. Cap by route, mirroring the backend's own
// limits (uploads.rs MAX_VIDEO_BYTES 50 MiB / MAX_IMAGE_BYTES 5 MiB,
// plus 1 MiB for multipart framing + sibling fields; Axum's 2 MiB
// default elsewhere). Seller bulk import (<=500 products, each with a
// <=10k-char description) gets 16 MiB so a legitimate full batch is
// not rejected. Anything over its cap is a 413 and the upload is cut
// off mid-stream — never buffered, never forwarded.
const MIB = 1024 * 1024;
// Council Loop 18 (FE-4, E8 §12): the two multipart upload routes.
// Single classification shared by the body caps below and the
// parallel-upload gate in proxyApi, so the two can't drift.
function uploadRouteKind(method, target) {
  if (method !== "POST") return null;
  const path = target.split("?")[0];
  if (path === "/api/v1/seller/kyc/documents") return "kyc";
  if (/^\/api\/v1\/seller\/products\/[^/]+\/images$/.test(path)) {
    return "image";
  }
  return null;
}
// Try-acquire only, never queue: a queue holds sockets and invites
// slow-drip slot parking, so at-limit uploads reject fast with 429.
// The read deadline is the companion bound — without it the gate
// would just convert memory-DoS into slot-parking. KYC allows 150 s
// (the frontend already allows 120 s for a 50 MiB video on a slow
// tunnel); product images 60 s. Worst-case buffered upload bodies
// in this process: 4 x 51 + 12 x 6 = 276 MiB.
const UPLOAD_GATES = {
  kyc: { maxConcurrent: 4, readDeadlineMs: 150_000 },
  image: { maxConcurrent: 12, readDeadlineMs: 60_000 },
};
const uploadInFlight = { kyc: 0, image: 0 };

function proxyBodyLimit(method, target) {
  const kind = uploadRouteKind(method, target);
  if (kind === "kyc") return 51 * MIB;
  if (kind === "image") return 6 * MIB;
  const path = target.split("?")[0];
  if (method === "POST" && path === "/api/v1/seller/products/bulk") {
    return 16 * MIB;
  }
  return 2 * MIB;
}

// Reject before/without buffering the body, answering with the
// standard error envelope. The client may still be uploading.
// Destroying the socket the moment the response flushes RSTs an
// upload that is still writing, and the client sees a network error
// instead of the envelope (verified isolated Loop 16: 6 MiB+1 image
// upload). So drain-and-discard the rest of the body — never
// buffered — up to one cap's worth of bytes, then cut the
// connection. A legitimate upload finishes writing and reads its
// response; an endless stream is still cut, with bounded discard
// work.
function sendProxyJsonReject(
  request,
  response,
  status,
  code,
  message,
  limit,
  extraHeaders = {},
  target = "",
) {
  const text = JSON.stringify({ error: { code, message } });
  let discarded = 0;
  request.on("data", (chunk) => {
    discarded += chunk.length;
    if (discarded > limit) request.socket.destroy();
  });
  request.resume();
  response
    .writeHead(status, {
      ...baseHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      // Loop 28 round 2: proxy-generated reject on an auth /
      // seller-register / authorized request is `no-store`, same
      // as the backend would stamp it (see isNoStoreApiRequest).
      "Cache-Control": proxyApiCacheControl(request, target),
      Connection: "close",
      ...extraHeaders,
    })
    .end(text);
}

function sendPayloadTooLarge(request, response, limit, target = "") {
  sendProxyJsonReject(
    request,
    response,
    413,
    "payload_too_large",
    `request body too large (max ${limit / MIB} MB)`,
    limit,
    {},
    target,
  );
}

// Read the request body under `limit` bytes. Resolves
// { body } on success (body undefined for GET/HEAD, whose bodies are
// drained-and-discarded under the same cap, never forwarded),
// { tooLarge: true } the moment the cap is passed (the rest of the
// upload is not read), { aborted: true } if the client goes away
// mid-body, or { timedOut: true } if `deadlineMs` (upload routes
// only; 0 = no deadline) passes before the body completes.
function readProxyBody(request, limit, deadlineMs = 0) {
  const keep = !["GET", "HEAD"].includes(request.method);
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const settle = (result) => {
      if (!settled) {
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(result);
      }
    };
    if (deadlineMs > 0) {
      timer = setTimeout(() => settle({ timedOut: true }), deadlineMs);
    }
    request.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        request.pause();
        settle({ tooLarge: true });
        return;
      }
      if (keep) chunks.push(chunk);
    });
    request.on("end", () =>
      settle({ body: keep ? Buffer.concat(chunks) : undefined }),
    );
    request.on("aborted", () => settle({ aborted: true }));
    request.on("error", () => settle({ aborted: true }));
    request.on("close", () => settle({ aborted: true }));
  });
}

async function proxyApi(request, response, target) {
  const limit = proxyBodyLimit(request.method, target);
  const kind = uploadRouteKind(request.method, target);
  if (kind === null) {
    await proxyApiBuffered(request, response, target, limit, 0);
    return;
  }
  // Council Loop 18 (FE-4, E8 §12): this proxy buffers the whole
  // upload before the backend ever sees it, so the gate must be
  // pre-auth and pre-buffer — a backend-only semaphore would not
  // bound memory here. First, an Authorization header must at least
  // be present (token validity stays the backend's job; the envelope
  // mirrors backend auth.rs), which kills unauthenticated buffering
  // outright. Then try-acquire a global slot for this kind; at the
  // limit, reject 429 without reading the body. The slot is held
  // across buffering AND the upstream round-trip (the buffered copy
  // lives until the upstream response is read) and released in
  // `finally`, covering too-large, aborted, timed-out,
  // upstream-error, and normal completion alike.
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || authorization.trim() === "") {
    sendProxyJsonReject(
      request,
      response,
      401,
      "unauthorized",
      "unauthorized: missing or malformed Authorization header",
      limit,
      {},
      target,
    );
    return;
  }
  const gate = UPLOAD_GATES[kind];
  if (uploadInFlight[kind] >= gate.maxConcurrent) {
    sendProxyJsonReject(
      request,
      response,
      429,
      "too_many_requests",
      "too many requests: too many uploads in progress; try again in a few seconds",
      limit,
      { "Retry-After": "5" },
      target,
    );
    return;
  }
  uploadInFlight[kind] += 1;
  try {
    await proxyApiBuffered(
      request,
      response,
      target,
      limit,
      gate.readDeadlineMs,
    );
  } finally {
    uploadInFlight[kind] -= 1;
  }
}

// Council Loop 29 (E7 P3-2): undici fetch rejects TRACE outright
// ("'TRACE' HTTP method is unsupported"), so the proxy catch-all
// mislabelled it 502 `Backend unavailable` while the backend
// answers a clean enveloped 405 + Allow. Forward TRACE with raw
// node:http instead — the backend's exact status, Allow, envelope
// (and message_bn) pass through the normal response path below.
// Only TRACE: CONNECT never reaches the request handler (node
// emits `connect`), and no other method needs this path. Returns
// the fetch-Response shape proxyApiBuffered consumes.
function fetchTraceUpstream(target, headers, body, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(`${backendUrl}${target}`);
    const upstreamRequest = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "TRACE",
        headers: {
          ...headers,
          ...(body && body.length
            ? { "content-length": body.length }
            : {}),
        },
        timeout: 30_000,
      },
      (upstreamResponse) => {
        const chunks = [];
        upstreamResponse.on("data", (chunk) => chunks.push(chunk));
        upstreamResponse.on("end", () => {
          const payload = Buffer.concat(chunks);
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(
            upstreamResponse.headers,
          )) {
            if (Array.isArray(value)) {
              for (const entry of value) responseHeaders.append(name, entry);
            } else if (value !== undefined) {
              responseHeaders.set(name, value);
            }
          }
          resolvePromise({
            status: upstreamResponse.statusCode ?? 502,
            headers: responseHeaders,
            arrayBuffer: async () =>
              payload.buffer.slice(
                payload.byteOffset,
                payload.byteOffset + payload.byteLength,
              ),
          });
        });
        upstreamResponse.on("error", rejectPromise);
      },
    );
    upstreamRequest.on("timeout", () =>
      upstreamRequest.destroy(new Error("backend TRACE timed out")),
    );
    if (signal) {
      const onAbort = () =>
        upstreamRequest.destroy(new Error("upstream aborted"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    upstreamRequest.on("error", rejectPromise);
    if (body && body.length) upstreamRequest.write(body);
    upstreamRequest.end();
  });
}

async function proxyApiBuffered(
  request,
  response,
  target,
  limit,
  readDeadlineMs,
) {
  // Forward any method + body to the backend and return its response.
  // Hop-by-hop headers are stripped; Authorization passes through (JWT
  // auth lives on the backend). Bodies are buffered under the
  // route-aware cap above (FE-4).
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    // Reject from the header alone, before reading a single byte.
    sendPayloadTooLarge(request, response, limit, target);
    return;
  }
  const read = await readProxyBody(request, limit, readDeadlineMs);
  if (read.timedOut) {
    // Slow-drip past the upload read deadline: cut the connection
    // (the caller's finally releases the gate slot). No envelope —
    // a client still uploading at the deadline has already outlived
    // its own upload timeout.
    request.socket.destroy();
    response.destroy();
    return;
  }
  if (read.tooLarge) {
    sendPayloadTooLarge(request, response, limit, target);
    return;
  }
  if (read.aborted) {
    response.destroy();
    return;
  }
  const body = read.body;
  let upstream;
  let payload;
  const gate = upstreamSignal(
    request,
    response,
    proxyTimeoutMs(request.method, target),
  );
  let clientIfNoneMatch;
  let handleInmLocally = false;
  try {
    const headers = stripHopByHopHeaders({ ...request.headers });
    delete headers.host;
    delete headers["content-length"];
    // FX4 (full scan 2026-12-06, P0-2): forward the real client IP
    // so the backend's per-IP rate limits are per-user, not one
    // shared 127.0.0.1 bucket. Loop 29 round 2: only from a
    // trusted tunnel hop (TRUST_PROXY set naming the peer AND
    // loopback peer — see applyForwardedClientIp); a direct local
    // caller's CF-Connecting-IP / X-Forwarded-For are stripped /
    // overwritten with its own peer IP, so rotating them cannot
    // mint a fresh backend bucket. The backend applies the same
    // TRUST_PROXY gate again on its side (main.rs
    // trusted_proxy_ip) and prefers CF-Connecting-IP over XFF.
    applyForwardedClientIp(request, headers);
    // Pinggy forwards bodiless POSTs as chunked; forwarding the
    // transfer-encoding header with a buffered (empty) body makes
    // undici fetch throw, which the catch below turns into a 502.
    // Strip it: fetch sets Content-Length from the buffered body.
    // Council Loop 26 (E8 P3): always fetch identity from the
    // backend and gzip here for clients that accept it. Forwarding
    // the client's Accept-Encoding would leave double-gzip /
    // already-decoded-body ambiguity (undici transparently
    // decompresses); stripping it makes `payload` below provably
    // the backend's raw bytes.
    delete headers["accept-encoding"];
    // Council Loop 28 (E7 P3): If-None-Match is handled locally
    // below, not forwarded. The client may send the gzip-variant
    // ETag (`"<hash>-gz"`, minted by this proxy), which the backend
    // has never seen and would never match; and an identity ETag
    // forwarded upstream would 304 even when this client now
    // accepts gzip and should get the gzip variant. Fetching the
    // full upstream body (loopback; the handler ran either way)
    // lets the variant ETag be computed and compared here.
    // Authorized requests keep the backend's by-design behaviour
    // (no ETag, INM ignored), and non-GET/HEAD preconditions stay
    // the backend's — only unauthenticated GET/HEAD is local.
    clientIfNoneMatch = request.headers["if-none-match"];
    // Loop 39 round 2: never answer a probe with a local 304 —
    // a probe response is `no-store` JSON the backend re-checks
    // (DB ping) on every hit, and `If-None-Match: *` used to turn
    // `/health` into a body-less 304 here while the backend
    // direct answers 200. Forward the header; the backend's
    // verdict (200/503 JSON) is the probe result.
    handleInmLocally =
      ["GET", "HEAD"].includes(request.method) &&
      !request.headers.authorization &&
      !isProbePath(target) &&
      typeof clientIfNoneMatch === "string";
    if (handleInmLocally) delete headers["if-none-match"];
    // Council Loop 27 (E8 P3): HEAD must report the headers GET
    // would return, but an upstream HEAD has an empty body, so the
    // buffered payload was 0 bytes — Content-Length: 0 and no
    // Content-Encoding/Vary even for gzip clients (GET gzip is
    // 12,353 B), misleading health checks/cache validators/size
    // probes. The gzipped length cannot be derived from the
    // upstream identity Content-Length, so issue a GET upstream
    // for HEAD, run it through the exact GET header/gzip path
    // below, and send headers only (body discarded at the end).
    // GET is safe/idempotent, and readProxyBody already drained
    // and discarded any HEAD request body, so nothing extra is
    // forwarded. Rate-limit/Server-Timing headers then also match
    // the GET they describe.
    upstream =
      request.method === "TRACE"
        ? await fetchTraceUpstream(target, headers, body, gate.signal)
        : await fetch(`${backendUrl}${target}`, {
            method: request.method === "HEAD" ? "GET" : request.method,
            headers,
            body,
            signal: gate.signal,
            // Affiliate Center: the track endpoint answers 302 +
            // Set-Cookie to the product page. Following it here
            // fetched /commerce.html from the backend (404 JSON)
            // and dropped the attribution cookie. Never follow
            // upstream redirects — pass 3xx through below.
            redirect: "manual",
          });
    // Body read under the same gate (headers-then-stall backend).
    payload = Buffer.from(await upstream.arrayBuffer());
  } catch {
    if (gate.state.clientGone || response.destroyed) return;
    logEvent("error", "proxy_upstream_failed", {
      method: request.method,
      path: target.split("?")[0],
      timedOut: gate.state.timedOut,
    });
    const text = gate.state.timedOut ? "Backend timed out" : "Backend unavailable";
    response
      .writeHead(gate.state.timedOut ? 504 : 502, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(text),
        // Loop 28 round 2: no upstream to forward from — stamp
        // `no-store` locally for auth / seller-register /
        // authorized requests, `no-cache` otherwise.
        "Cache-Control": proxyApiCacheControl(request, target),
      })
      .end(text);
    return;
  } finally {
    gate.cleanup();
  }
  const upstreamContentType = upstream.headers.get("content-type");
  const contentType = upstreamContentType ?? "application/json";
  const headers = {
    ...baseHeaders,
    // Loop 28 round 2 (E7 P3-3): forward the backend's
    // `Cache-Control` verbatim when it carries `no-store`
    // (auth / seller-register / authorized) instead of
    // downgrading it to the hardcoded `no-cache` below; public
    // catalogue reads keep `no-cache` + ETag untouched. This
    // headers object also backs the local-304 path, so a
    // no-store 304 keeps `no-store` too.
    // Loop 39 round 2: probes keep `no-store` even if an upstream
    // ever omitted it — a cached probe verdict is a false health
    // signal. All other paths keep the policy above unchanged.
    "Cache-Control":
      upstreamNoStoreCacheControl(upstream) ??
      (isProbePath(target) ? "no-store" : "no-cache"),
    // 304 must not carry a Content-Length for the (absent) body;
    // every other status reports the exact buffered length — for
    // HEAD that is the would-be GET length (see upstream GET above).
    ...(upstream.status === 304
      ? {}
      : { "Content-Length": payload.length }),
  };
  // Loop 28 (E7 P3): don't invent a Content-Type on a 304 the
  // backend sent without one — a 304 describes the cached
  // response, it is not itself a JSON body.
  if (upstream.status !== 304 || upstreamContentType) {
    headers["Content-Type"] = contentType;
  }
  // Loop 28 (E7 P2/P3): pass the backend's CORS allow-* and
  // security headers (CSP, X-Frame-Options DENY) through verbatim
  // instead of stripping them / downgrading DENY to SAMEORIGIN.
  // Nothing is synthesized: a disallowed Origin gets no
  // allow-origin here exactly as it would direct from :3001.
  passThroughProxyHeaders(upstream, headers);
  // Affiliate Center: pass redirect target + cookies through so
  // the track 302 reaches the visitor with its attribution cookie.
  if (upstream.status >= 300 && upstream.status < 400) {
    const location = upstream.headers.get("location");
    if (location) headers.Location = location;
    const setCookies =
      typeof upstream.headers.getSetCookie === "function"
        ? upstream.headers.getSetCookie()
        : [upstream.headers.get("set-cookie")].filter(Boolean);
    if (setCookies.length) headers["Set-Cookie"] = setCookies;
  }
  // Council Loop 26 (E8 P3): API JSON was never compressed
  // (products?per_page=100 68,296 B identity vs 12,222 B gzip).
  // Gzip compressible bodies over the same floor as static files
  // when the client accepts it. The decompressed bytes are the
  // backend payload verbatim — error envelopes unchanged; small
  // envelopes stay identity under the floor. Never gzip a body
  // the backend already encoded (defense in depth: the upstream
  // fetch above requests identity) or a no-body status.
  const upstreamEncoding = upstream.headers.get("content-encoding");
  const gzipEligible =
    compressible.has(contentType.split(";")[0].trim()) &&
    payload.length > GZIP_MIN_BYTES &&
    upstream.status !== 204 &&
    upstream.status !== 304 &&
    (!upstreamEncoding || upstreamEncoding === "identity");
  const willGzip = gzipEligible && acceptsGzip(request);
  // Loop 28 (E7 P2): merge, never replace, Vary — backend
  // `Origin, Access-Control-Request-Method, …` plus this proxy's
  // Accept-Encoding whenever the representation can differ by it
  // (200s and 304s alike, so caches key both variants).
  const vary = mergeVary(
    upstream.headers.get("vary"),
    gzipEligible ||
      (upstream.status === 304 &&
        compressible.has(contentType.split(";")[0].trim()))
      ? ["Accept-Encoding"]
      : [],
  );
  if (vary) headers.Vary = vary;
  // Council Loop 29 (E7 P3-1): axum's MethodRouter 405 bypasses
  // the backend response policy, so it arrives with no CSP, no
  // X-Frame-Options and no Vary. Fill the API defaults here when
  // (and only when) upstream sent none — never override a value
  // the backend did send. Cache-Control is already stamped above
  // (no-cache / no-store).
  if (upstream.status === 405) {
    if (upstream.headers.get("content-security-policy") === null) {
      headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
    }
    if (upstream.headers.get("x-frame-options") === null) {
      headers["X-Frame-Options"] = "DENY";
    }
    const vary405 = mergeVary(headers.Vary, ["Origin", "Accept-Language"]);
    if (vary405) headers.Vary = vary405;
  }
  // Loop 28 (E7 P3): strong ETag per variant — identity keeps the
  // backend tag, gzip gets `"<inner>-gz"` (see variantEtag).
  // Council Loop 29 (E7 P3-5): /stores (and any other public read
  // the backend leaves untagged) had no ETag to pass through, so
  // it could never revalidate. Mint a strong SHA-256 tag over the
  // exact payload in the proxy — only for unauthenticated
  // GET/HEAD 200s that are not no-store, mirroring where the
  // backend itself tags. Authorized/no-store responses stay
  // untagged exactly as the backend leaves them. The local
  // If-None-Match verdict below then answers 304s for minted
  // tags too; Cache-Control stays no-cache, so clients still
  // revalidate every time — only the body transfer is saved.
  const upstreamEtag = upstream.headers.get("etag");
  const mintedEtag =
    !upstreamEtag &&
    upstream.status === 200 &&
    (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.authorization &&
    !request.headers.cookie &&
    // Loop 39 round 2: no minted validator on a probe either
    // (already implied by its upstream `no-store`; explicit so a
    // header change upstream cannot make probes revalidatable).
    !isProbePath(target) &&
    !upstreamNoStoreCacheControl(upstream)
      ? `"${createHash("sha256").update(payload).digest("hex")}"`
      : null;
  const responseEtag = variantEtag(upstreamEtag ?? mintedEtag, willGzip);
  if (responseEtag) headers.etag = responseEtag;
  // Council Loop 1 (F17 / E15 P3): the backend emits RateLimit-* on
  // counted read GETs and Retry-After on 429s — forward them so live
  // clients actually see them.
  // Council Loop 5 (SFE4, E8-P2-2): also forward server-timing — the
  // backend emits it on every response and the proxy was dropping it.
  // Council Loop 6 (SFE4, E8-P1-2): also forward allow — the backend
  // emits it on 405s and the proxy was dropping it on all 8 probes.
  // (etag is handled above, per-variant, since Loop 28.)
  for (const name of [
    "allow",
    // Loop 29: a backend Last-Modified (when it sends one) must
    // reach the client or IMS revalidation is impossible via :3000.
    "last-modified",
    "retry-after",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "server-timing",
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  // Council Loop 38 (S3, E7 carried P3): API OPTIONS answered
  // Allow: GET,HEAD — omitting OPTIONS itself, though the
  // backend plainly supports it (it just answered). Append
  // OPTIONS to the forwarded Allow on OPTIONS responses only;
  // 405 Allow values and Access-Control-Allow-Methods are the
  // backend's own and pass through untouched.
  if (request.method === "OPTIONS") {
    const allow = headers.allow
      ? headers.allow.split(",").map((method) => method.trim()).filter(Boolean)
      : [];
    if (!allow.some((method) => method.toUpperCase() === "OPTIONS")) {
      allow.push("OPTIONS");
    }
    headers.allow = allow.join(", ");
  }
  // Loop 28: local If-None-Match verdict (see handleInmLocally).
  // Weak/list/`*` all match; the tag compared is THIS variant's,
  // so an identity tag on a gzip request (and vice versa) is a
  // 200 with the requested variant, not a wrong-variant 304.
  if (
    handleInmLocally &&
    upstream.status === 200 &&
    (ifNoneMatchMatches(clientIfNoneMatch, responseEtag) ||
      clientIfNoneMatch.split(",").some((tag) => tag.trim() === "*"))
  ) {
    delete headers["Content-Length"];
    delete headers["Content-Type"];
    if (willGzip) headers["Content-Encoding"] = "gzip";
    response.writeHead(304, headers).end();
    return;
  }
  let responseBody = payload;
  if (willGzip) {
    // Council Loop 27 (E8 P3): cache the gzipped API body (see
    // cachedApiGzip). Key = target URL + SHA-256 of the exact
    // payload + upstream ETag when present, so a hit is only ever
    // served for byte-identical upstream bytes — the upstream is
    // still fetched and authorized on every request, nothing stale
    // or cross-user can leak, only the compression is reused.
    // Only cacheable reads (GET, and HEAD via its upstream GET)
    // with a 200 are stored; mutations/errors gzip uncached.
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      upstream.status === 200
    ) {
      const bodyHash = createHash("sha256").update(payload).digest("hex");
      const upstreamEtag = upstream.headers.get("etag") ?? "-";
      responseBody = await cachedApiGzip(
        `api|${target}|${bodyHash}|${upstreamEtag}`,
        async () => payload,
      );
    } else {
      responseBody = gzipSync(payload);
    }
    headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = responseBody.length;
  }
  response.writeHead(upstream.status, headers);
  // HEAD reports the headers GET would return (gzipped length
  // included) with no body.
  if (request.method === "HEAD") response.end();
  else response.end(responseBody);
}

function sendRedirect(response, location) {
  // FIX-B1 (2026-11-30): /help and /returns-policy redirect to the
  // matching commerce view. 302 (temporary): the target view may move.
  const body = `Redirecting to ${location}`;
  response
    .writeHead(302, {
      ...baseHeaders,
      Location: location,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Security-Policy": STATIC_CSP,
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-cache",
    })
    .end(body);
}

// Council Loop 33 (E5-33-3): trailing-slash / double-slash
// shapes (/terms.html/, /privacy.html//, /w//wholesale-tech.html,
// /commerce.html/?view=help, //privacy.html) served 200 with the
// static public-origin head — wrong origin on loopback, EN head
// even with ?lang=bn, old canonLang — because resolve() quietly
// normalised them past injectPageMeta's exact-path matching.
// They now 301 to the canonical path (query preserved), so the
// one real URL serves the patched head. Only shapes whose
// normalised target is a real file / known route redirect;
// bogus paths (/nope/, /w/) keep their plain 404, and /api +
// /uploads never reach here (proxied earlier, backend owns
// their slash semantics). Location is always a single-slash
// relative path built from the decoded pathname — a raw
// //evil.example target can only become /evil.example (404),
// never a protocol-relative open redirect.
const SLASH_REDIRECT_ROUTES = new Set([
  "/",
  "/help",
  "/returns-policy",
  "/sitemap.xml",
  "/robots.txt",
  "/security.txt",
  "/.well-known/security.txt",
]);
async function slashCanonicalRedirect(request, response, url, path) {
  const rawPath = (request.url ?? "").split(/[?#]/)[0];
  // Leading // parses as a HOST in new URL (//privacy.html ->
  // host privacy.html, path /), so recover the intended path
  // from the raw target; //api was already answered earlier.
  let candidate = path;
  const leadingDoubleSlash = rawPath.startsWith("//");
  if (leadingDoubleSlash) {
    try {
      candidate = decodeURIComponent("/" + rawPath.replace(/^\/+/, ""));
    } catch {
      return null;
    }
  }
  if (
    !leadingDoubleSlash &&
    !candidate.includes("//") &&
    !candidate.endsWith("/")
  ) {
    return null;
  }
  if (candidate === "/") return null;
  let target =
    candidate.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  if (target === candidate && !leadingDoubleSlash) return null;
  // /index.html/ canonicalises home, not to the file URL.
  if (target === "/index.html") target = "/";
  // A leading-// target redirects even when bogus (//nope ->
  // /nope 404): the intended path is unambiguous and serving
  // home for it (the old parse) is simply wrong. Other slash
  // shapes redirect only to a real file/route, so /nope/
  // keeps its plain 404.
  if (!leadingDoubleSlash && !SLASH_REDIRECT_ROUTES.has(target)) {
    const file = resolve(root, "." + unversionAssetPath(target));
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
    try {
      if (!(await stat(file)).isFile()) return null;
    } catch {
      return null;
    }
  }
  const location =
    encodeURI(target).replaceAll("#", "%23").replaceAll("?", "%3F") +
    url.search;
  const body = `Redirecting to ${location}`;
  response.writeHead(301, {
    ...baseHeaders,
    Location: location,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Security-Policy": STATIC_CSP,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-cache",
  });
  if (request.method === "HEAD") response.end();
  else response.end(body);
  return true;
}

// Council Loop 27 (E5 P3): sitemap/robots origins reflected the raw
// Host + X-Forwarded-Proto headers — `Host: evil.example.com` put all
// 70 locs (and the robots Sitemap line) on the attacker's host,
// poisonable if the origin is ever directly reachable or a response
// is cached. The origin is now resolved, never reflected:
//   1. SITE_ORIGIN env (configured canonical origin) wins outright.
//   2. Loopback hosts keep http + their own host:port (local dev).
//   3. Allowlisted public hosts (the live tunnel hostname, plus any
//      comma-separated ALLOWED_HOSTS entries, host or host:port) get
//      https — X-Forwarded-Proto is ignored entirely, so it cannot
//      downgrade or invent a scheme either.
//   4. Anything else (unknown/malformed/missing Host) falls back to
//      http://localhost:<port> instead of echoing the request.
const configuredSiteOrigin = (() => {
  const raw = process.env.SITE_ORIGIN;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
})();
const allowedSiteHosts = new Set([
  "nook.npcautomators.com",
  "admin.nook.npcautomators.com",
  "affiliate.nook.npcautomators.com",
  "admin-nook.npcautomators.com",
  "affiliate-nook.npcautomators.com",
  "seller.nook.npcautomators.com",
  "seller-nook.npcautomators.com",
  ...(process.env.ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean),
]);
function siteOrigin(request) {
  if (configuredSiteOrigin) return configuredSiteOrigin;
  const rawHost = (request.headers.host ?? "").trim().toLowerCase();
  const match = rawHost.match(
    /^(\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/,
  );
  if (!match || (match[2] && Number(match[2]) > 65535)) {
    return `http://localhost:${port}`;
  }
  const hostname = match[1].replace(/\.$/, "");
  const host = match[2] ? `${hostname}:${match[2]}` : hostname;
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") {
    return `http://${host}`;
  }
  if (allowedSiteHosts.has(hostname) || allowedSiteHosts.has(host)) {
    // Portal subdomains serve the same pages; canonical/sitemap
    // origin must stay the main public origin or crawlers see
    // duplicate copies (QA 2026-12-15).
    if (hostname !== "nook.npcautomators.com") {
      return "https://nook.npcautomators.com";
    }
    return `https://${host}`;
  }
  return `http://localhost:${port}`;
}

// Council Loop 30 (fix-server): per-view static meta injection.
// commerce.html's static head is deliberately fail-closed (generic
// description, robots=noindex, bare-shell canonical) because one
// shell serves every ?view= and only its head script knew the
// view — but OG scrapers / non-JS crawlers run no JS, so every
// shared help/contact/categories link previewed as the generic
// noindex shell. The server now mirrors that head script's
// syncMeta verdict into the initial HTML: same known/gated view
// lists, same per-view descriptions (copied verbatim from
// commerce.html metaDesc), same keep-list (view/id/article, the
// last only for help), canonical/og/hreflang absolutized against
// siteOrigin (allowlist/configured, never the raw Host). The head
// script re-runs the identical logic pre-paint (and on title
// changes / not-found flags, which only the client can know), so
// JS clients see no change; scrapers finally see the real view.
// Language: only an explicit ?lang=en|bn is known server-side —
// a stored BN preference stays the head script's job, exactly as
// before. Titles are injected only where the view's own h1/title
// string is known verbatim (help/contact/returns/categories/
// wholesale/seller-register); product/store titles need catalogue
// data and are never invented here.
const META_DESC = {
  help: ["Nook Market Help Center — answers about orders, delivery, returns, refunds and selling on Nook.", "Nook Market সহায়তা কেন্দ্র — অর্ডার, ডেলিভারি, ফেরত, রিফান্ড ও Nook-এ বিক্রি সম্পর্কে উত্তর।"],
  contact: ["Contact Nook Market — send a message about an order, a store, or using Nook.", "Nook Market-এর সঙ্গে যোগাযোগ — অর্ডার, দোকান বা Nook ব্যবহার সম্পর্কে বার্তা পাঠান।"],
  "returns-policy": ["Nook Market returns and refunds — the 15-day return window, 90-day non-receipt cover, and how to open a return.", "Nook Market ফেরত ও রিফান্ড — ১৫ দিনের ফেরতের সময়, না পাওয়ার ক্ষেত্রে ৯০ দিনের সুরক্ষা, এবং ফেরত খোলার উপায়।"],
  protection: ["Buyer Protection on Nook Market — cover for items that do not arrive, arrive damaged, or are not as described.", "Nook Market-এ ক্রেতা সুরক্ষা — পণ্য না পৌঁছালে, ক্ষতিগ্রস্ত অবস্থায় পৌঁছালে, বা বর্ণনার সঙ্গে না মিললে সুরক্ষা।"],
  ipr: ["Report intellectual-property infringement on Nook Market.", "Nook Market-এ মেধাস্বত্ব লঙ্ঘনের প্রতিবেদন করুন।"],
  transparency: ["Nook Market Transparency Center — how the marketplace works and how listings are handled.", "Nook Market স্বচ্ছতা কেন্দ্র — মার্কেটপ্লেস কীভাবে কাজ করে এবং তালিকা কীভাবে পরিচালিত হয়।"],
  affiliate: ["Nook Market affiliate programme in Bangladesh — invite-only pilot with manual approval. Approved affiliates create tracking links and earn commission per campaign; no fixed rate is promised.", "বাংলাদেশে Nook Market অ্যাফিলিয়েট প্রোগ্রাম — শুধু আমন্ত্রিতদের পরীক্ষামূলক প্রোগ্রাম, অনুমোদন ম্যানুয়াল। অনুমোদিত অ্যাফিলিয়েটরা ট্র্যাকিং লিংক তৈরি করেন এবং ক্যাম্পেইন অনুযায়ী কমিশন পান; কোনো নির্দিষ্ট হারের প্রতিশ্রুতি নেই।"],
  categories: ["Browse all categories on Nook Market, a marketplace for Bangladesh. Prices are shown in taka (BDT).", "Nook Market-এর সব বিভাগ দেখুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।"],
  seller: ["Sell on Nook Market — open a store and list products for buyers in Bangladesh.", "Nook Market-এ বিক্রি করুন — দোকান খুলুন এবং বাংলাদেশের ক্রেতাদের জন্য পণ্য তালিকাভুক্ত করুন।"],
  wholesale: ["Wholesale on Nook Market — volume pricing and supplier listings for Bangladesh.", "Nook Market-এ পাইকারি — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা।"],
  superdeals: ["SuperDeals on Nook Market — discounted products for buyers in Bangladesh. Prices are shown in taka (BDT).", "Nook Market-এ সুপারডিলস — বাংলাদেশের ক্রেতাদের জন্য ছাড়ের পণ্য। দাম টাকায় (BDT) দেখানো হয়।"],
  "seller-register": ["Sell on Nook Market — register your store and list products for buyers in Bangladesh.", "Nook Market-এ বিক্রি করুন — আপনার দোকান নিবন্ধন করুন এবং বাংলাদেশের ক্রেতাদের জন্য পণ্য তালিকাভুক্ত করুন।"],
  // Council Loop 33 (E5-33-1): the 8 views that still fell back
  // to META_GENERIC_DESC get their own EN/BN description,
  // mirroring each view's rendered heading copy (suite.js).
  // injectCommerceMeta also splices these into commerce.html's
  // syncMeta metaDesc so the rendered head keeps them.
  "": ["Explore Nook Market — categories, wholesale, suppliers, samples and seller pages for Bangladesh. Prices are shown in taka (BDT).", "Nook Market ঘুরে দেখুন — বাংলাদেশের জন্য বিভাগ, পাইকারি, সরবরাহকারী, নমুনা ও বিক্রেতার পাতা। দাম টাকায় (BDT) দেখানো হয়।"],
  global: ["Global shopping on Nook Market — shop offers with international delivery options for buyers in Bangladesh.", "Nook Market-এ বৈশ্বিক কেনাকাটা — বাংলাদেশের ক্রেতাদের জন্য আন্তর্জাতিক ডেলিভারি অপশনসহ অফার কিনুন।"],
  suppliers: ["Supplier directory on Nook Market — browse stores with products and compare suppliers in Bangladesh.", "Nook Market-এ সরবরাহকারীর ডিরেক্টরি — পণ্য আছে এমন স্টোর দেখুন এবং বাংলাদেশে সরবরাহকারীদের তুলনা করুন।"],
  samples: ["Sample center on Nook Market — explore products you can request before placing a bulk order.", "Nook Market-এ নমুনা কেন্দ্র — বাল্ক অর্ডার দেওয়ার আগে অনুরোধ করা যায় এমন পণ্য দেখুন।"],
  trade: ["Trade services on Nook Market — review the steps from sourcing to delivery, including samples and protection.", "Nook Market-এ বাণিজ্য সেবা — নমুনা ও সুরক্ষাসহ সোর্সিং থেকে ডেলিভারি পর্যন্ত ধাপগুলো দেখুন।"],
  store: ["Stores on Nook Market — browse storefronts and shop products from sellers in Bangladesh.", "Nook Market-এ দোকান — স্টোরফ্রন্ট দেখুন এবং বাংলাদেশের বিক্রেতাদের পণ্য কিনুন।"],
  rfq: ["Request for quotation on Nook Market — describe what you need, then review your saved requests.", "Nook Market-এ দরপত্রের অনুরোধ — আপনার কী প্রয়োজন তা বর্ণনা করুন, তারপর সংরক্ষিত অনুরোধগুলো দেখুন।"],
  compare: ["Compare products on Nook Market — review up to four products side by side before you buy.", "Nook Market-এ পণ্যগুলো তুলনা করুন — কেনার আগে সর্বোচ্চ চারটি পণ্য পাশাপাশি দেখে তুলনা করুন।"],
};
const META_GENERIC_DESC = [
  "Nook Market is a marketplace for Bangladesh — browse categories, help, returns and seller pages. Prices are shown in taka (BDT).",
  "Nook Market বাংলাদেশের একটি মার্কেটপ্লেস — বিভাগ, সহায়তা, ফেরত ও বিক্রেতার পাতা দেখুন। দাম টাকায় (BDT) দেখানো হয়।",
];
// [EN, BN] — the view's own rendered heading/crumb string
// (suite.js / seller.js / store-language.js dictionary), so the
// static title matches what a JS client ends up showing.
// Council Loop 33 (E5-33-1): every sitemap commerce view now
// has one — the 13 that shipped the generic "Nook Market"
// title (bare, global, suppliers, samples, trade, store, rfq,
// compare, protection, ipr, transparency, affiliate, seller)
// plus wholesale's missing BN title.
const META_TITLE = {
  help: ["Help Center", "সহায়তা কেন্দ্র"],
  contact: ["Contact Nook", "Nook-এর সঙ্গে যোগাযোগ"],
  "returns-policy": ["Returns & Refunds", "ফেরত ও রিফান্ড"],
  categories: ["All categories", "সব বিভাগ"],
  wholesale: ["Wholesale marketplace", "পাইকারি মার্কেটপ্লেস"],
  "seller-register": ["Sell on Nook", "নুকে বিক্রি করুন"],
  superdeals: ["SuperDeals", "সুপারডিলস"],
  "": ["Explore the marketplace", "মার্কেটপ্লেস ঘুরে দেখুন"],
  global: ["Global shopping", "বৈশ্বিক কেনাকাটা"],
  suppliers: ["Supplier directory", "সরবরাহকারীর ডিরেক্টরি"],
  samples: ["Sample center", "নমুনা কেন্দ্র"],
  trade: ["Trade services", "বাণিজ্য সেবা"],
  store: ["Stores", "দোকান"],
  rfq: ["Request for quotation", "দরপত্রের অনুরোধ"],
  compare: ["Compare products", "পণ্যগুলো তুলনা করুন"],
  protection: ["Buyer protection", "ক্রেতা সুরক্ষা"],
  ipr: ["Report IPR infringement", "আইপিআর লঙ্ঘনের অভিযোগ জানান"],
  transparency: ["Transparency Center", "স্বচ্ছতা কেন্দ্র"],
  affiliate: ["Nook Affiliate Programme in Bangladesh", "বাংলাদেশে নুক অ্যাফিলিয়েট প্রোগ্রাম"],
  seller: ["Seller Center", "বিক্রেতা কেন্দ্র"],
};
const META_GATED_VIEWS = new Set([
  "cart", "checkout", "account", "orders", "order", "confirmation",
  "disputes-reports", "wishlist", "search",
]);
const META_KNOWN_VIEWS = new Set([
  "", "categories", "search", "superdeals", "wholesale-cat",
  "wholesale-category", "department", "product", "global",
  "wholesale", "suppliers", "samples", "trade", "store", "rfq",
  "cart", "checkout", "orders", "order", "confirmation",
  "returns-policy", "disputes-reports", "ipr", "transparency",
  "affiliate", "account", "wishlist", "compare", "help",
  "protection", "contact", "seller", "seller-register",
]);
// Council Loop 34 (E5 P2): help articles that do not apply to
// Nook — foreign-tax / Korea-bank / quarantine notices whose own
// titles say "Not applicable to Nook", plus the coupon articles
// while coupons are decided OFF (coupon-coins stays indexable:
// coins are still live). Affiliate SEO (2026-12-16):
// "coupon-affiliate" ("Do you have an Affiliate Program?") is NOT
// a coupon article — its body describes the live invite-only
// affiliate programme — so it was removed from this set: it is
// indexable and joins the sitemap via the articles loop in
// buildSitemap. Every other article below is unchanged. They
// stay readable at their URL but
// ship noindex + self-canonical, hreflang dropped, and leave
// the sitemap (sendSitemap) until coupons return / a notice
// becomes applicable. Rendered half: pinned in
// injectCommerceMeta like an empty department.
const META_NOINDEX_HELP_ARTICLES = new Set([
  "tax-korea", "tax-eu", "tax-nz", "tax-astep",
  "refund-korea-bank", "rules-quarantine",
  "coupon-apply", "coupon-why-not", "coupon-get",
  "coupon-combine", "coupon-not-received",
  "rules-coupon-terms",
]);
// Council Loop 37 (S2): client search/filter/pagination params.
// A non-empty value on home (injectHomeMeta) or any commerce
// view (injectCommerceMeta) is a filtered duplicate of the
// clean landing/view: noindex + hreflang dropped, canonical
// still naming the clean URL. Identity params (view/id/
// article/slug/dept/department/lang/sub) are NOT in this list
// and keep their own rules; plain landings/views are untouched.
const FILTER_NOINDEX_PARAMS = [
  "q", "search", "min", "max",
  "page", "sort", "brand", "rating", "seller", "deal", "stock",
  "deals",
];
// Affiliate SEO (2026-12-16): programme copy shared by the
// server-rendered initial HTML (injectCommerceMeta) and the
// FAQPage JSON-LD. The strings mirror the visible suite.js
// affiliatePage() copy verbatim (EN + BN) so crawlers, schema
// and JS readers all see the same honest terms: invite-only
// pilot, manual approval, dashboard tracking links for approved
// affiliates, approval + KYC before earning/withdrawing, and
// commission per campaign with no fixed rate promised (any
// Demo-labelled figure is an example). Keep in sync with
// suite.js affiliatePage() when either side changes.
// Canonical decision: /commerce.html?view=affiliate stays the
// canonical programme URL everywhere (canonical/OG/hreflang/
// sitemap/breadcrumbs) because suite routing keys off ?view=;
// /affiliate-programme[/] 301-redirects to it (see router),
// preserving lang and other query params.
const AFFILIATE_PROGRAMME_COPY = {
  en: {
    crumb: "Affiliate programme",
    home: "Home",
    h1: "Nook Affiliate Programme in Bangladesh",
    summary:
      "Promote Nook products to your audience in Bangladesh. The programme is an invite-only pilot with manual approval; approved affiliates create tracking links in the dashboard, and commission is set per campaign with no fixed rate promised.",
    pilotHeading: "Invite-only pilot",
    pilotBody:
      "Nook's product-affiliate programme is an invite-only pilot with manual approval. Register your interest below; approved affiliates can create tracking links in the Affiliate Dashboard and share them in their channels. Approval and KYC verification are required before earning commission or withdrawing. Commission rates are set per campaign — there is no fixed rate promised on this page, and any figure labelled Demo is an example, not a promised rate.",
    termsLabel: "Read the Affiliate Terms and Rules",
    dashboardLabel: "Open Affiliate Dashboard",
    stepsHeading: "Promote and earn in 4 simple steps",
    steps: [
      ["1. Choose products and create tracking links", "Approved affiliates pick products from the live Nook catalogue and create tracking links in the Affiliate Dashboard."],
      ["2. Promote in your channels", "Share your links where your audience already is — any of the 8 channels below."],
      ["3. Bring more traffic and orders", "Orders that come through your links can count toward commission, subject to approval, KYC verification and the campaign terms."],
      ["4. Get commission", "Commission is set per campaign, with no fixed rate promised. Earning and withdrawal require approval and KYC verification; any figure labelled Demo is an example, not a promised rate."],
    ],
    faqHeading: "Frequently asked questions",
    faqs: [
      ["How does the Affiliate Program work?", "The programme is an invite-only pilot with manual approval. Approved affiliates choose products from the Nook catalogue, create tracking links in the Affiliate Dashboard, share them in their channels, and can earn commission on orders that come through those links, subject to approval, KYC verification and the campaign terms."],
      ["Who can join?", "The pilot is invite-only. Anyone who can promote products to an audience in Bangladesh can register interest; approval is manual, and approval plus KYC verification are required before earning commission or withdrawing."],
      ["What commission rate will I earn?", "Commission rates are set per campaign, so no fixed rate is promised on this page. Any figure labelled Demo in the dashboard is an example, not a promised rate."],
      ["What kind of support does Nook provide?", "Approved affiliates get the Affiliate Dashboard for tracking links, clicks, orders and earnings, and help through the Help Center. An affiliate API and real-time order pushes are not available yet."],
      ["How do I join?", "Fill in the register-interest form above — it is sent to Nook under your account, so you need to be signed in. Approval is manual; read the Affiliate Terms and Rules before you start, and complete KYC verification before earning or withdrawing."],
    ],
  },
  bn: {
    crumb: "অ্যাফিলিয়েট প্রোগ্রাম",
    home: "হোম",
    h1: "বাংলাদেশে নুক অ্যাফিলিয়েট প্রোগ্রাম",
    summary:
      "বাংলাদেশে আপনার দর্শকদের কাছে নুকের পণ্য প্রচার করুন। প্রোগ্রামটি শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক এবং অনুমোদন ম্যানুয়াল; অনুমোদিত অ্যাফিলিয়েটরা ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন, এবং কমিশন নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী — কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না।",
    pilotHeading: "শুধু আমন্ত্রিতদের পরীক্ষামূলক প্রোগ্রাম",
    pilotBody:
      "নুকের পণ্য-অ্যাফিলিয়েট প্রোগ্রাম শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক এবং অনুমোদন ম্যানুয়াল। নিচে আপনার আগ্রহ নিবন্ধন করুন; অনুমোদিত অ্যাফিলিয়েটরা অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করে নিজের চ্যানেলে শেয়ার করতে পারেন। কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন। কমিশনের হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী — এই পাতায় কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না, এবং Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।",
    termsLabel: "অ্যাফিলিয়েট শর্তাবলি পড়ুন",
    dashboardLabel: "অ্যাফিলিয়েট ড্যাশবোর্ড খুলুন",
    stepsHeading: "৪টি সহজ ধাপে প্রচার করুন ও আয় করুন",
    steps: [
      ["১. পণ্য বেছে নিন ও ট্র্যাকিং লিংক তৈরি করুন", "অনুমোদিত অ্যাফিলিয়েটরা লাইভ নুক ক্যাটালগ থেকে পণ্য বেছে অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন।"],
      ["২. আপনার চ্যানেলে প্রচার করুন", "আপনার দর্শক যেখানে আছেন সেখানে আপনার লিংক শেয়ার করুন — নিচের ৮টি চ্যানেলের যেকোনোটিতে।"],
      ["৩. আরও ট্র্যাফিক ও অর্ডার আনুন", "আপনার লিংক দিয়ে আসা অর্ডার অনুমোদন, KYC যাচাই ও ক্যাম্পেইনের শর্ত সাপেক্ষে কমিশনে গোনা হতে পারে।"],
      ["৪. কমিশন পান", "কমিশন নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী, কোনো নির্দিষ্ট হারের প্রতিশ্রুতি নেই। অর্জন ও উত্তোলনের জন্য অনুমোদন ও KYC যাচাই প্রয়োজন; Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।"],
    ],
    faqHeading: "সচরাচর জিজ্ঞাসিত প্রশ্ন",
    faqs: [
      ["অ্যাফিলিয়েট প্রোগ্রাম কীভাবে কাজ করে?", "প্রোগ্রামটি শুধু আমন্ত্রিতদের জন্য পরীক্ষামূলক এবং অনুমোদন ম্যানুয়াল। অনুমোদিত অ্যাফিলিয়েটরা নুক ক্যাটালগ থেকে পণ্য বেছে অ্যাফিলিয়েট ড্যাশবোর্ডে ট্র্যাকিং লিংক তৈরি করেন, নিজের চ্যানেলে শেয়ার করেন, এবং অনুমোদন, KYC যাচাই ও ক্যাম্পেইনের শর্ত সাপেক্ষে সেই লিংক দিয়ে আসা অর্ডারে কমিশন পেতে পারেন।"],
      ["কে যোগ দিতে পারেন?", "পাইলট শুধু আমন্ত্রিতদের জন্য। বাংলাদেশে দর্শকদের কাছে পণ্য প্রচার করতে পারেন এমন যে কেউ আগ্রহ নিবন্ধন করতে পারেন; অনুমোদন ম্যানুয়াল, এবং কমিশন অর্জন বা উত্তোলনের আগে অনুমোদন ও KYC যাচাই প্রয়োজন।"],
      ["আমি কত কমিশন পাব?", "কমিশনের হার নির্ধারণ হয় ক্যাম্পেইন অনুযায়ী, তাই এই পাতায় কোনো নির্দিষ্ট হারের প্রতিশ্রুতি দেওয়া হয় না। ড্যাশবোর্ডে Demo লেখা কোনো সংখ্যা উদাহরণ মাত্র, প্রতিশ্রুত হার নয়।"],
      ["নুক কী ধরনের সহায়তা দেয়?", "অনুমোদিত অ্যাফিলিয়েটরা ট্র্যাকিং লিংক, ক্লিক, অর্ডার ও আয়ের জন্য অ্যাফিলিয়েট ড্যাশবোর্ড পান, এবং সহায়তা পান সহায়তা কেন্দ্র থেকে। অ্যাফিলিয়েট API ও রিয়েল-টাইম অর্ডার পুশ এখনো উপলব্ধ নয়।"],
      ["আমি কীভাবে যোগ দেব?", "উপরের আগ্রহ নিবন্ধনের ফর্মটি পূরণ করুন — এটি আপনার অ্যাকাউন্টে নুকে পাঠানো হবে, তাই সাইন ইন থাকতে হবে। অনুমোদন ম্যানুয়াল; শুরু করার আগে অ্যাফিলিয়েট শর্তাবলি পড়ুন, এবং অর্জন বা উত্তোলনের আগে KYC যাচাই সম্পন্ন করুন।"],
    ],
  },
};
// Council Loop 38 (S4, E5 P3): the taxonomy names the tech
// department "Electronics" (BN ইলেকট্রনিকস) — byte-identical
// to the electronics alias landing (tech+phones+computers+
// gaming), so two self-canonical indexable URLs shipped one
// static title/description. The rendered EN H1/title already
// say "Tech"; give the tech department that distinct identity
// in the static head (home landing, commerce department/
// wholesale views, /w/wholesale-tech shell) EN + BN. Taxonomy/
// store-language naming itself is FE-owned (F1-6); this server
// override keeps the heads distinct until it lands there.
const META_TECH_IDENTITY = { en: "Tech", bn: "টেক" };
// Loop 38 (S4) rendered half: market.js/suite.js still render
// the taxonomy name (BN title/H1 ইলেকট্রনিকস, verified
// Playwright) over the distinct static head. Pin exact-string
// swaps, guarded by the LIVE query naming tech — SPA
// navigation to the electronics alias (same strings) is never
// rewritten. Fold into taxonomy/store-language (F1-6), then
// delete this pin and the override above.
function techIdentityPinScript(guardJs) {
  const swaps = [
    ["Electronics · Nook Market", "Tech · Nook Market"],
    ["ইলেকট্রনিকস · নুক মার্কেট", "টেক · নুক মার্কেট"],
    ["Electronics Wholesale · Nook Market", "Tech Wholesale · Nook Market"],
    ["ইলেকট্রনিকস পাইকারি · নুক মার্কেট", "টেক পাইকারি · নুক মার্কেট"],
    ["Electronics", "Tech"],
    ["ইলেকট্রনিকস", "টেক"],
    ["Electronics Wholesale", "Tech Wholesale"],
    ["ইলেকট্রনিকস পাইকারি", "টেক পাইকারি"],
    [
      "Shop Electronics on Nook Market — a marketplace for Bangladesh. Prices are shown in taka (BDT).",
      "Shop Tech on Nook Market — a marketplace for Bangladesh. Prices are shown in taka (BDT).",
    ],
    [
      "Nook Market-এ ইলেকট্রনিকস কিনুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।",
      "Nook Market-এ টেক কিনুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।",
    ],
    [
      "Electronics wholesale on Nook Market — volume pricing and supplier listings for Bangladesh. Prices are shown in taka (BDT).",
      "Tech wholesale on Nook Market — volume pricing and supplier listings for Bangladesh. Prices are shown in taka (BDT).",
    ],
    // Commerce syncMeta overwrites the dept desc with the
    // generic one rendered (verified Playwright) — swap that
    // exact string too, per language.
    [
      "Nook Market is a marketplace for Bangladesh — browse categories, help, returns and seller pages. Prices are shown in taka (BDT).",
      "Shop Tech on Nook Market — a marketplace for Bangladesh. Prices are shown in taka (BDT).",
    ],
    [
      "Nook Market বাংলাদেশের একটি মার্কেটপ্লেস — বিভাগ, সহায়তা, ফেরত ও বিক্রেতার পাতা দেখুন। দাম টাকায় (BDT) দেখানো হয়।",
      "Nook Market-এ টেক কিনুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।",
    ],
    [
      "ইলেকট্রনিকস পাইকারি Nook Market-এ — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা। দাম টাকায় (BDT) দেখানো হয়।",
      "টেক পাইকারি Nook Market-এ — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা। দাম টাকায় (BDT) দেখানো হয়।",
    ],
  ];
  return (
    `<script>(function(){try{var swaps=${jsonForInlineScript(swaps)};` +
    `var apply=function(){if(!(${guardJs}))return;` +
    `swaps.forEach(function(r){` +
    `if(document.title===r[0])document.title=r[1];` +
    `document.querySelectorAll('meta[property="og:title"],meta[name="description"],meta[property="og:description"]').forEach(function(m){if(m.getAttribute("content")===r[0])m.setAttribute("content",r[1]);});` +
    `["h1","#page-title span","#catalogue-title"].forEach(function(sel){document.querySelectorAll(sel).forEach(function(el){if(el.textContent.trim()===r[0])el.textContent=r[1];});});` +
    `});};` +
    `apply();document.addEventListener("DOMContentLoaded",apply);` +
    `if(window.MutationObserver){var t=document.querySelector("title");` +
    `if(t)new MutationObserver(apply).observe(t,{childList:true});` +
    `var h=document.getElementById("page-title")||document.querySelector("h1");` +
    `if(h)new MutationObserver(apply).observe(h,{childList:true,subtree:true,characterData:true});}` +
    `}catch(e){}})();</script>`
  );
}
const escapeAttr = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
// Council Loop 32 P0 (E2): JSON.stringify does NOT escape
// `</script>`, so splicing JSON.stringify(param) into an inline
// <script> let `id=</script><script>…` close the element and
// execute (product/store/help). EVERY value spliced into inline
// script / JSON-LD goes through this: <, >, & and the JS line
// separators U+2028/U+2029 become \uXXXX escapes, which the JS
// parser (and JSON parser) decode back to the exact string, so
// equality checks against the live query still match byte-for-
// byte while the HTML parser never sees a tag open/close.
const escapeForInlineScript = (json) =>
  json
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
const jsStringLiteral = (value) =>
  escapeForInlineScript(JSON.stringify(String(value)));
const jsonForInlineScript = (value) =>
  escapeForInlineScript(JSON.stringify(value));
// Rewrite one head tag in place, or INSERT it before </head>
// when the shell ships none. Patterns anchor on the tag name +
// identifying attribute so comment prose mentioning e.g.
// robots=noindex can never match. Scan 2026-12-18 P1 #25: the
// 5 legal + 25 /w/ shells ship NO canonical/OG/Twitter/hreflang
// tags at all, so replace-only injection silently no-oped and
// those pages served with none of them. An empty replacement
// (tag removal) never inserts.
function setHeadTag(html, pattern, replacement) {
  // Loop 32 audit: a string replacement interprets $&, $', $` in
  // the REPLACEMENT — an entity name containing "$'" would splice
  // the rest of the document into the title/meta. Function
  // replacer inserts the replacement literally.
  if (pattern.test(html)) return html.replace(pattern, () => replacement);
  if (!replacement || !html.includes("</head>")) return html;
  return html.replace("</head>", () => `    ${replacement}\n  </head>`);
}
const metaTag = (attr, name, content) =>
  `<meta ${attr}="${name}" content="${escapeAttr(content)}" />`;
// Council Loop 36 (E5 P2): 246/725 catalogue descriptions end
// with an internal provenance sentence ("Product from the
// Myntra fashion catalogue (Hugging Face …, row N)"). Strip it
// at the display layer (Product JSON-LD + meta/og description)
// so crawlers never see the source catalogue; the stored data
// is untouched (data cleanup is a separate decision). The
// second pattern catches wording variants of the same
// provenance sentence (Hugging Face … row N).
const stripCatalogueProvenance = (value) =>
  String(value)
    .replace(
      /\s*Product from the Myntra fashion catalogue\s*\(Hugging Face[^)]*\)\.?/gi,
      "",
    )
    .replace(
      /\s*[^.!?]*\bHugging Face\b[^.!?]*\brow\s+\d+\b[^.!?]*[.!?]?/gi,
      "",
    )
    .replace(/\s{2,}/g, " ")
    .trim();
function injectSharedMeta(html, origin, bn) {
  let out = html;
  // Shells with no OG block at all (legal//w/, P1 #25) get the
  // baseline og:type/site_name here; product pages overwrite
  // og:type=product after this runs.
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:type"[^>]*>/,
    metaTag("property", "og:type", "website"),
  );
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:site_name"[^>]*>/,
    metaTag("property", "og:site_name", "Nook Market"),
  );
  // Council Loop 34 (E5 P2): real 1200x630 share image
  // (public/icons/og-image.png, brand orange + white Nook
  // wordmark) instead of the 32px favicon every share preview
  // used to render. Dimensions/type declared so scrapers need
  // not fetch to lay out the card; twitter:card upgrades to
  // summary_large_image to match. Rendered half: commerce
  // syncMeta's og/twitter:image lines are patched in
  // injectCommerceMeta; home/legal//w/ head scripts only
  // absolutize the static content, so this rewrite suffices.
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:image"[^>]*>/,
    metaTag("property", "og:image", `${origin}/icons/og-image.png`),
  );
  if (!/property="og:image:width"/.test(out) && /property="og:image"/.test(out)) {
    out = out.replace(
      /(<meta[^>]*property="og:image"[^>]*>)/,
      (m) =>
        `${m}\n    <meta property="og:image:width" content="1200" />\n    <meta property="og:image:height" content="630" />\n    <meta property="og:image:type" content="image/png" />`,
    );
  }
  out = setHeadTag(
    out,
    /<meta[^>]*name="twitter:image"[^>]*>/,
    metaTag("name", "twitter:image", `${origin}/icons/og-image.png`),
  );
  out = setHeadTag(
    out,
    /<meta[^>]*name="twitter:card"[^>]*>/,
    metaTag("name", "twitter:card", "summary_large_image"),
  );
  // Council Loop 41 round 2 (FE-4 handoff): per-view og:title /
  // og:description were injected server-side (commerce views,
  // help articles, products, BN legal//w//home) but the static
  // twitter:title/description stayed generic/EN, so non-JS
  // scrapers previewed "Nook Market" for every shared view.
  // Mirror the FINAL og values (this runs after every
  // setTitleAndDesc caller) into twitter:*, creating the tags
  // where the shell ships none (home). The extracted content is
  // already attribute-escaped, so it is reused verbatim — no
  // double-escaping, exactly the og value. og:image:alt is
  // injected when absent (brand card = logo; a valid product
  // overwrites it with the product name in injectCommerceMeta,
  // where its own photo replaces the brand image). Existing
  // tags are rewritten in place, never duplicated.
  if (!/property="og:image:alt"/.test(out) && /property="og:image"/.test(out)) {
    out = out.replace(
      /(<meta[^>]*property="og:image"[^>]*>)/,
      (m) =>
        `${m}\n    <meta property="og:image:alt" content="Nook Market logo" />`,
    );
  }
  for (const [ogName, twitterName] of [
    ["og:title", "twitter:title"],
    ["og:description", "twitter:description"],
  ]) {
    const ogTag = out.match(
      new RegExp(`<meta[^>]*property="${ogName}"[^>]*>`),
    )?.[0];
    const content = ogTag?.match(/content="([^"]*)"/)?.[1];
    if (content === undefined) continue;
    const tag = `<meta name="${twitterName}" content="${content}" />`;
    const twitterPattern = new RegExp(
      `<meta[^>]*name="${twitterName}"[^>]*>`,
    );
    if (twitterPattern.test(out)) {
      out = out.replace(twitterPattern, () => tag);
    } else if (/<meta[^>]*name="twitter:card"[^>]*>/.test(out)) {
      out = out.replace(
        /(<meta[^>]*name="twitter:card"[^>]*>)/,
        (m) => `${m}\n    ${tag}`,
      );
    } else {
      out = out.replace("</head>", () => `    ${tag}\n  </head>`);
    }
  }
  // JSON-LD Organization logo: 512px PNG, not the favicon.
  out = out.replace(
    /"logo":"[^"]*\/favicon\.ico"/,
    () => `"logo":"${origin}/icons/icon-512.png"`,
  );
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:locale"[^>]*>/,
    metaTag("property", "og:locale", bn ? "bn_BD" : "en_US"),
  );
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:locale:alternate"[^>]*>/,
    metaTag("property", "og:locale:alternate", bn ? "en_US" : "bn_BD"),
  );
  // Scan 2026-12-18 (SEO P3): the static WebSite JSON-LD carries
  // a SearchAction whose target (view=search&q=…) is a noindex
  // search-results URL — advertising a sitelinks searchbox that
  // lands on a deindexed duplicate. Strip potentialAction
  // server-side (index/commerce HTML is not owned here); restore
  // it only pointing at an indexable search surface.
  out = out.replace(
    /,\"potentialAction\":\{\"@type\":\"SearchAction\",\"target\":\{.*?\},\"query-input\":\"[^\"]*\"\}/,
    "",
  );
  // Council Loop 33 (E5-33-2): the 5 legal shells ship no
  // manifest link (138/143 sitemap URLs had one). Inject the
  // same link home/commerce carry when absent — server-side,
  // since the legal HTML is not owned here. Idempotent: pages
  // that already link the manifest are untouched.
  if (!/rel="manifest"/.test(out)) {
    out = out.replace(
      "</head>",
      () => '    <link rel="manifest" href="/manifest.webmanifest" />\n  </head>',
    );
  }
  // JSON-LD names the canonical public origin statically; point it
  // at the serving origin (loopback dev / configured SITE_ORIGIN).
  if (origin !== "https://nook.npcautomators.com") {
    out = out.replaceAll("https://nook.npcautomators.com", origin);
  }
  if (bn) out = out.replace('<html lang="en">', '<html lang="bn">');
  return out;
}
function setCanonicalAndAlternates(html, canonical, alternates) {
  // alternates: {en, bn, "x-default"} hrefs, or null to drop them
  // (noindex views canonicalise home with no hreflang, mirroring
  // syncMeta's not-found/gated pattern).
  let out = setHeadTag(
    html,
    /<link[^>]*rel="canonical"[^>]*>/,
    `<link rel="canonical" href="${escapeAttr(canonical)}" />`,
  );
  out = setHeadTag(
    out,
    /<meta[^>]*property="og:url"[^>]*>/,
    metaTag("property", "og:url", canonical),
  );
  for (const lang of ["en", "bn", "x-default"]) {
    const pattern = new RegExp(
      `<link[^>]*rel="alternate"[^>]*hreflang="${lang}"[^>]*>`,
    );
    out = setHeadTag(
      out,
      pattern,
      // Loop 34: alternates may be partial (legal pages drop
      // bn — see injectShellMeta); a missing lang drops its
      // link instead of minting href="undefined".
      alternates?.[lang]
        ? `<link rel="alternate" hreflang="${lang}" href="${escapeAttr(alternates[lang])}" />`
        : "",
    );
  }
  return out;
}
// Council Loop 31 (fix-server, E5-31-1/2/6): department + help
// article names are read from the shipped frontend data files
// (taxonomy.js departments, store-language.js departmentsBn +
// labels dict, help.js ARTICLES) instead of a copied list that
// would drift — the same files the page renders from. Parsed
// once and re-parsed only when an mtime moves (checked at most
// every 30 s). Runtime department order = the 42 taxonomy rows
// plus the 5 API-seeded rows applyApiDepartments() appends
// (store-language.js departmentsBn is index-aligned to exactly
// that order, 47 entries); the 5 appended EN names are the
// backend seed names. If parsing ever yields too little, the
// department map falls back to the embedded verified 47 and
// help articles fail closed (unknown article = noindex).
const META_API_DEPARTMENTS = [
  ["industrial", "Industrial & Scientific"],
  ["kindle", "Kindle & eBooks"],
  ["movies", "Movies & TV"],
  ["music", "Music, CDs & Vinyl"],
  ["prime", "Streaming & Video"],
];
const META_FALLBACK_DEPARTMENTS = {
  women: "Women’s Fashion", men: "Men’s Fashion", girls: "Girls’ Fashion",
  boys: "Boys’ Fashion", footwear: "Shoes & Footwear",
  accessories: "Jewelry, Watches & Accessories", luggage: "Luggage & Travel Gear",
  tech: "Electronics", phones: "Phones & Telecommunications",
  computers: "Computers, Office & Security", home: "Home & Kitchen",
  furniture: "Furniture", lighting: "Lights & Lighting", appliances: "Appliances",
  beauty: "Beauty & Personal Care", health: "Health & Household",
  sports: "Sports & Outdoors", automotive: "Automotive & Motorcycle",
  motorcycles: "Motorcycles & Powersports", tools: "Tools & Home Improvement",
  baby: "Baby & Maternity", toys: "Toys, Kids & Hobbies", pets: "Pet Supplies",
  garden: "Patio, Lawn & Garden", grocery: "Grocery & Gourmet Food",
  office: "Office & School Supplies", crafts: "Arts, Crafts & Sewing",
  books: "Books & Media", gaming: "Video Games", software: "Software",
  gift: "Novelty & Special Use", collectibles: "Handmade & Collectibles",
  security: "Security & Protection", weddings: "Weddings & Events",
  hair: "Hair Extensions & Wigs", business: "Business, Industry & Science",
  fabric: "Textiles & Fabric", digital: "Digital Services",
  "food-service": "Food Service & Hospitality",
  equipment: "Commercial Equipment & Machinery", renewable: "Renewable Energy",
  "wholesale-packaging": "Packaging & Printing",
  industrial: "Industrial & Scientific", kindle: "Kindle & eBooks",
  movies: "Movies & TV", music: "Music, CDs & Vinyl", prime: "Streaming & Video",
};
const jsString = (raw) => {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
};

// Council Loop 39 FE-4 (E5 schema opportunity): BreadcrumbList +
// FAQPage structured data, built from the same shipped data the
// pages render (help.js ARTICLES bodies/groups, suite.js returns
// FAQ, storefront.js aeMenuRows wholesale labels) so schema text
// cannot drift from visible text. Parsers below read JS string /
// template literals only; anything unparseable fails closed (the
// schema block is omitted, never invented).
function parseJsLiteral(text, start) {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  const quote = text[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  i += 1;
  let value = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else {
        value += { n: "\n", t: "\t", r: "\r" }[next] ?? next ?? "";
        i += 2;
      }
      continue;
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") {
      // Template interpolation: only articleUrl("id") occurs in
      // help bodies — resolve it to the real article URL (it sits
      // inside an href the text stripper drops anyway); any other
      // interpolation contributes no visible text we can prove.
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const inner = text.slice(i + 2, j - 1);
      const article = inner.match(/articleUrl\("([\w-]+)"\)/);
      if (article) value += `/commerce.html?view=help&article=${article[1]}`;
      i = j;
      continue;
    }
    if (ch === quote) return { value, end: i + 1 };
    value += ch;
    i += 1;
  }
  return null;
}
function parseJsLiteralArgs(text, start, count) {
  const values = [];
  let i = start;
  for (let n = 0; n < count; n += 1) {
    const parsed = parseJsLiteral(text, i);
    if (!parsed) return null;
    values.push(parsed.value);
    i = parsed.end;
    while (i < text.length && /[\s,]/.test(text[i])) i += 1;
  }
  return values;
}
// Visible-text form of an HTML fragment (FAQ answers): tags out,
// entities decoded, whitespace collapsed — what a reader sees.
function stripHtmlText(html) {
  return String(html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|#39|rsquo|lsquo|rdquo|ldquo|nbsp|mdash|ndash);/g,
      (m) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
        "&#39;": "'", "&rsquo;": "’", "&lsquo;": "‘", "&rdquo;": "”",
        "&ldquo;": "“", "&nbsp;": " ", "&mdash;": "—", "&ndash;": "–" })[m])
    .replace(/\s+/g, " ")
    .trim();
}
function ldScriptTag(obj) {
  return `    <script type="application/ld+json">${jsonForInlineScript(obj)}</script>\n`;
}
function injectLd(html, objects) {
  const tags = objects.filter(Boolean).map(ldScriptTag).join("");
  return tags ? html.replace("</head>", () => `${tags}  </head>`) : html;
}
// items: [[name, absoluteUrl], ...] mirroring the visible crumb.
function breadcrumbLd(items) {
  if (!items || items.length < 2) return null;
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map(([name, item], index) => ({
      "@type": "ListItem",
      position: index + 1,
      name,
      item,
    })),
  };
}
// qas: [[question, answerText], ...] matching visible Q&A.
function faqLd(qas) {
  const mainEntity = (qas ?? [])
    .filter(([q, a]) => q && a)
    .map(([name, text]) => ({
      "@type": "Question",
      name,
      acceptedAnswer: { "@type": "Answer", text },
    }));
  return mainEntity.length
    ? { "@context": "https://schema.org", "@type": "FAQPage", mainEntity }
    : null;
}
let metaDataCache = { checkedAt: 0, stamp: "", data: null };
async function loadMetaData() {
  const now = Date.now();
  if (metaDataCache.data && now - metaDataCache.checkedAt < 30_000) {
    return metaDataCache.data;
  }
  const files = {
    taxonomy: resolve(root, "market-assets/taxonomy.js"),
    language: resolve(root, "market-assets/store-language.js"),
    help: resolve(root, "market-assets/help.js"),
    // Loop 39: wholesale crumb labels (aeMenuRows) + returns FAQ.
    storefront: resolve(root, "market-assets/storefront.js"),
    suite: resolve(root, "market-assets/suite.js"),
  };
  let stamp = "";
  const texts = {};
  try {
    const infos = await Promise.all(
      Object.values(files).map((file) => stat(file)),
    );
    stamp = infos.map((info) => info.mtimeMs).join("|");
    if (metaDataCache.data && stamp === metaDataCache.stamp) {
      metaDataCache.checkedAt = now;
      return metaDataCache.data;
    }
    const [taxonomy, language, help, storefront, suite] = await Promise.all(
      Object.values(files).map((file) => readFile(file, "utf8")),
    );
    texts.taxonomy = taxonomy;
    texts.language = language;
    texts.help = help;
    texts.storefront = storefront;
    texts.suite = suite;
  } catch {
    // Unreadable data files: keep the last good parse, else the
    // embedded department fallback with no help articles.
    if (metaDataCache.data) return metaDataCache.data;
    const departments = new Map(
      Object.entries(META_FALLBACK_DEPARTMENTS).map(([slug, en]) => [
        slug,
        { en, bn: en, subs: [] },
      ]),
    );
    return {
      departments,
      articles: new Map(),
      labels: new Map(),
      aeLabels: new Map(),
      returnsFaq: [],
    };
  }
  const deptSection = texts.taxonomy.slice(
    texts.taxonomy.indexOf("export const departments"),
    texts.taxonomy.indexOf("export const departmentMap"),
  );
  // Loop 32 round2: third field is the pipe-joined subcategory
  // names — parsed too so ?sub= can be validated server-side
  // even when the backend catalogue check is unavailable.
  const deptRows = [
    ...deptSection.matchAll(/\[\s*"([^"]+)",\s*"([^"]+)",\s*"([^"]*)"/g),
  ].map((match) => [match[1], match[2], match[3]]);
  const bnSection = texts.language.match(
    /const departmentsBn = \[([\s\S]*?)\];/,
  );
  const departmentsBn = bnSection
    ? [...bnSection[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
        jsString(match[1]),
      )
    : [];
  const runtimeRows = [
    ...deptRows,
    ...META_API_DEPARTMENTS.map(([slug, en]) => [slug, en, ""]),
  ];
  const departments = new Map();
  if (deptRows.length >= 40) {
    runtimeRows.forEach(([slug, en, children], index) => {
      departments.set(slug, {
        en,
        bn: departmentsBn[index] ?? en,
        subs: children ? children.split("|").filter(Boolean) : [],
      });
    });
  } else {
    for (const [slug, en] of Object.entries(META_FALLBACK_DEPARTMENTS)) {
      departments.set(slug, { en, bn: en, subs: [] });
    }
  }
  const labelsSection = texts.language.slice(
    texts.language.indexOf("const labels = {"),
    texts.language.indexOf("export const label"),
  );
  const labels = new Map();
  for (const match of labelsSection.matchAll(
    /^\s*"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)",/gm,
  )) {
    labels.set(jsString(match[1]), jsString(match[2]));
  }
  const helpSection = texts.help.slice(
    texts.help.indexOf("const ARTICLES = {"),
    texts.help.indexOf("const groupOf"),
  );
  const articles = new Map();
  for (const match of helpSection.matchAll(
    /^ {2}(?:"([^"]+)"|([\w-]+)):\s*(\{|A\()/gm,
  )) {
    const id = match[1] ?? match[2];
    const tail = helpSection.slice(match.index, match.index + 400);
    const titleMatch =
      tail.match(/title:\s*"((?:[^"\\]|\\.)*)"/) ??
      tail.match(/A\(\s*"((?:[^"\\]|\\.)*)"/);
    if (!id || !titleMatch) continue;
    const en = jsString(titleMatch[1]);
    // Loop 39: group + static bodies for the article breadcrumb
    // (Help Center > group > title, as rendered) and FAQPage
    // (question-form titles only, answer = the rendered body).
    // Picker/recovery articles are object literals with no body,
    // so they naturally get neither FAQ nor a body.
    let group = null;
    let body = null;
    let bodyBn = null;
    if (match[3] === "A(") {
      const args = parseJsLiteralArgs(
        helpSection,
        match.index + match[0].length,
        5,
      );
      if (args) {
        group = args[1];
        body = args[3];
        bodyBn = args[4];
      }
    } else {
      const groupMatch = tail.match(/group:\s*"((?:[^"\\]|\\.)*)"/);
      if (groupMatch) group = jsString(groupMatch[1]);
    }
    articles.set(id, { en, bn: labels.get(en) ?? en, group, body, bodyBn });
  }
  // Loop 39: aeMenuRows wholesale labels (first row wins, exactly
  // like aeLabelFor's find in suite.js).
  const aeLabels = new Map();
  const aeSection = texts.storefront.slice(
    texts.storefront.indexOf("export const aeMenuRows"),
    texts.storefront.indexOf("];", texts.storefront.indexOf("export const aeMenuRows")),
  );
  for (const match of aeSection.matchAll(
    /\[\s*"([\w-]+)",\s*"((?:[^"\\]|\\.)*)"\]/g,
  )) {
    if (!aeLabels.has(match[1])) aeLabels.set(match[1], jsString(match[2]));
  }
  // Loop 39: returns-policy FAQ (suite.js returnsPolicyPage faq()
  // calls: question EN/BN, answer t(EN, BN) inside a <p> template).
  const returnsFaq = [];
  const returnsStart = texts.suite.indexOf("function returnsPolicyPage()");
  if (returnsStart !== -1) {
    const returnsEnd = texts.suite.indexOf("\nfunction ", returnsStart + 10);
    const returnsSection = texts.suite.slice(
      returnsStart,
      returnsEnd === -1 ? undefined : returnsEnd,
    );
    for (const match of returnsSection.matchAll(/\bfaq\(/g)) {
      const questions = parseJsLiteralArgs(
        returnsSection,
        match.index + match[0].length,
        2,
      );
      if (!questions) continue;
      const answerAt = returnsSection.indexOf("${t(", match.index);
      if (answerAt === -1) continue;
      const answers = parseJsLiteralArgs(returnsSection, answerAt + 4, 2);
      if (!answers) continue;
      returnsFaq.push({
        q: questions,
        a: answers.map((answer) => stripHtmlText(answer)),
      });
    }
  }
  const data = { departments, articles, labels, aeLabels, returnsFaq };
  metaDataCache = { checkedAt: now, stamp, data };
  return data;
}
// Council Loop 32 round2 (E1 P2-1): the primary nav does not link
// the 47 taxonomy departments — it links four category GROUPS
// (discovery.js categoryGroups, market.js categories labels) plus
// deals (SuperDeals, discount>=25% over the whole catalogue).
// The server treated all five as unknown departments, so every
// nav landing shipped canonical-home + noindex + EN home title
// (BN included). They are real home landings: self-canonical,
// distinct EN/BN title/description/JSON-LD, hreflang. BN names
// are the store-language.js labels the nav already renders.
// `deals` is THE canonical SuperDeals URL (every in-site link
// points here); commerce.html?view=superdeals renders the same
// listing and canonicalises to /?department=deals instead of
// competing as a second indexable copy. Both stay usable.
// Aliases are home-only: commerce department/wholesale-cat
// views render taxonomy departments, so an alias there stays
// a bogus-department noindex (E5-32-2 behaviour unchanged).
const META_ALIAS_DEPARTMENTS = {
  electronics: {
    en: "Electronics", bn: "ইলেকট্রনিকস",
    members: ["tech", "phones", "computers", "gaming"],
  },
  fashion: {
    en: "Fashion", bn: "ফ্যাশন",
    members: ["women", "men", "footwear", "girls", "boys"],
  },
  "home-living": {
    en: "Home & Living", bn: "বাড়ি ও বসবাস",
    members: ["home", "furniture", "lighting", "garden"],
  },
  "beauty-health": {
    en: "Beauty & Health", bn: "সৌন্দর্য ও স্বাস্থ্য",
    members: ["beauty", "health"],
  },
  deals: { en: "SuperDeals", bn: "সুপারডিলস", members: null },
};
// Council Loop 32 round2 (E1 P3-1/P3-4): department stock +
// subcategory truth from the backend (GET /departments carries
// per-sub product_count; the sums match products?department=
// totals exactly, 725). Cached 5 min on success, 15 s on error,
// last-good kept on error. Unknown (never fetched / backend
// down at boot) is NOT empty: a taxonomy department's existence
// is proven by the shipped data, so a transient backend outage
// must not deindex stocked pages or drop them from the sitemap.
let deptCatalogCache = { expires: 0, data: null };
async function loadDeptCatalog(timeoutMs = 800) {
  if (deptCatalogCache.data && deptCatalogCache.expires > Date.now()) {
    return deptCatalogCache.data;
  }
  if (!deptCatalogCache.data && deptCatalogCache.expires > Date.now()) {
    return null;
  }
  try {
    const response = await fetch(`${backendUrl}/api/v1/departments`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) throw new Error("departments status");
    const body = await response.json();
    const rows = Array.isArray(body?.data) ? body.data : null;
    if (!rows || rows.length < 40) throw new Error("departments shape");
    const catalog = new Map();
    for (const row of rows) {
      if (!row?.id) continue;
      const subs = (Array.isArray(row.subcategories) ? row.subcategories : [])
        .filter((sub) => sub?.id && sub?.name)
        .map((sub) => ({
          id: String(sub.id),
          name: String(sub.name),
          count: Number(sub.product_count) || 0,
        }));
      catalog.set(String(row.id), {
        count: subs.reduce((sum, sub) => sum + sub.count, 0),
        subs,
      });
    }
    deptCatalogCache = { expires: Date.now() + 300_000, data: catalog };
    return catalog;
  } catch {
    deptCatalogCache = {
      expires: Date.now() + 15_000,
      data: deptCatalogCache.data,
    };
    return deptCatalogCache.data;
  }
}
// Stock verdict for a taxonomy slug or alias group: true only
// when the backend proves 0; null when unknown (fail open).
function deptIsEmpty(catalog, slug) {
  if (!catalog) return null;
  const alias = META_ALIAS_DEPARTMENTS[slug];
  if (alias) {
    if (!alias.members) return false; // deals: catalogue-wide sale
    let total = 0;
    for (const member of alias.members) {
      const row = catalog.get(member);
      if (!row) return null;
      total += row.count;
    }
    return total === 0;
  }
  const row = catalog.get(slug);
  // A loaded catalog (>=40 departments, enforced on load) that
  // has no row for this slug proves it holds no stocked
  // products — treat as empty, not unknown. Fail-open null is
  // only for "catalog itself unavailable" (above).
  return row ? row.count === 0 : true;
}
// Mirror of discovery.js slugSub (sub id form: & -> and).
const slugSubName = (name) =>
  String(name ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
// Is ?sub= a real subcategory in scope? Scope = the department
// (alias: its members; deals/all/none: every department).
// Accepted forms mirror discovery.js invalidFilterParams: the
// display name (any case), its slug, the full backend id
// ("women-bottoms"), or "<dept>-<slug>". Taxonomy children and
// backend subs are unioned (API-only subs like women Bottoms
// are real). Returns null when neither source knows any sub
// (validation impossible — fail open, never noindex on a guess).
function subIsKnown(departments, catalog, deptSlug, subRaw) {
  const alias = deptSlug ? META_ALIAS_DEPARTMENTS[deptSlug] : null;
  const scope =
    deptSlug && deptSlug !== "all" && !alias
      ? [deptSlug]
      : alias?.members ?? [...departments.keys()];
  const raw = subRaw.trim().slice(0, 80);
  const rawLower = raw.toLowerCase();
  const rawSlug = slugSubName(raw);
  let sawAny = false;
  for (const slug of scope) {
    const names = new Set(departments.get(slug)?.subs ?? []);
    const apiSubs = catalog?.get(slug)?.subs ?? [];
    for (const sub of apiSubs) names.add(sub.name);
    if (names.size || apiSubs.length) sawAny = true;
    for (const sub of apiSubs) {
      if (sub.id.toLowerCase() === rawLower) return true;
    }
    for (const name of names) {
      if (
        name.toLowerCase() === rawLower ||
        slugSubName(name) === rawSlug ||
        `${slug}-${slugSubName(name)}` === rawLower
      ) {
        return true;
      }
    }
  }
  return sawAny ? false : null;
}
// Batch A #7: demo catalogue entries are not real listings —
// [DEMO]-prefixed products and the demo store (slug demo-store /
// nook-demo-store, name "Demo Store" / "Nook Demo Store") ship
// noindex and stay out of the sitemap; real products/stores are
// unaffected. Name/slug markers only, never a guess from price.
const isDemoProductName = (name) =>
  /^\[DEMO\]/i.test(String(name ?? "").trim());
const isDemoStoreIdentity = (slug, name) => {
  const slugText = String(slug ?? "").trim().toLowerCase();
  const nameText = String(name ?? "").trim();
  return (
    slugText === "demo-store" ||
    slugText === "nook-demo-store" ||
    isDemoProductName(nameText) ||
    /^(?:nook )?demo store$/i.test(nameText)
  );
};
// Council Loop 31 (E5-31-2): product/store existence is verified
// against the backend before the static shell's fail-closed
// noindex is lifted. Short timeout, small TTL cache (valid 5
// min, bogus 1 min, backend error 15 s); any error/timeout is
// fail-closed noindex for that param view, never indexable.
const entityCache = new Map();
const entityInflight = new Map();
async function verifyEntity(kind, id) {
  if (!id || id.length > 128 || /[\s/\\?#]/.test(id)) {
    return { state: "bogus", name: null };
  }
  const key = `${kind}:${id}`;
  const cached = entityCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.verdict;
  // Single-flight: concurrent hits on one bogus/valid entity
  // share one backend check instead of stampeding it.
  if (entityInflight.has(key)) return entityInflight.get(key);
  const promise = verifyEntityUncached(kind, id, key).finally(() =>
    entityInflight.delete(key),
  );
  entityInflight.set(key, promise);
  return promise;
}
async function verifyEntityUncached(kind, id, key) {
  let verdict;
  try {
    const response = await fetch(
      `${backendUrl}/api/v1/${kind === "product" ? "products" : "stores"}/${encodeURIComponent(id)}`,
      { signal: AbortSignal.timeout(800), headers: { Accept: "application/json" } },
    );
    if (response.status === 200) {
      const body = await response.json().catch(() => null);
      const name = body?.data?.name;
      verdict =
        typeof name === "string" && name.trim()
          ? {
              state: "valid",
              name: name.trim(),
              // Store canonical identity (slug form) so id- and
              // slug-spelled store URLs canonicalise to one URL.
              slug:
                typeof body.data.slug === "string" && /^[\w-]+$/.test(body.data.slug)
                  ? body.data.slug
                  : null,
              // Loop 35 (E5 P2): product fields for the Product
              // JSON-LD / og:type / og:image head injection.
              // Raw backend values; validated at injection time.
              product:
                kind === "product"
                  ? {
                      price: body.data.price,
                      stock: body.data.stock,
                      image:
                        body.data.image_path ??
                        body.data.images?.[0]?.url ??
                        null,
                      brand: body.data.brand ?? null,
                      // Loop 39: category slug for the PDP
                      // breadcrumb (Home > category > product).
                      category: body.data.category ?? null,
                      description: body.data.description ?? null,
                      // Batch A #7: owning-store identity so a
                      // demo-store product is noindex even if
                      // its own name loses the [DEMO] prefix.
                      storeName: body.data.store_name ?? null,
                      storeSlug: body.data.store_slug ?? null,
                    }
                  : null,
            }
          : { state: "error", name: null };
    } else if (response.status === 404) {
      verdict = { state: "bogus", name: null };
    } else {
      verdict = { state: "error", name: null };
    }
  } catch {
    verdict = { state: "error", name: null };
  }
  if (entityCache.size >= 500) entityCache.clear();
  entityCache.set(key, {
    verdict,
    expires:
      Date.now() +
      (verdict.state === "valid"
        ? 300_000
        : verdict.state === "bogus"
          ? 600_000 /* negative cache 10m: bogus-slug repeats stay free */
          : 15_000),
  });
  return verdict;
}
// Product name URLs (2026-12-16): /product/<slug>-<id> is THE
// canonical product URL (canonical/OG/hreflang/JSON-LD/sitemap);
// /p/<slug>-<id> and the legacy /commerce.html?view=product&id=
// 301 to it. The slug is display-only — the trailing id is the
// identity, so a renamed product 301s its old slug to the new
// one and a wrong/empty slug still resolves. Ids are TEXT (uuids
// for seller products, hyphenated slugs for some catalogue rows),
// so resolution is: trailing uuid first (one backend check),
// otherwise each hyphen suffix as a candidate id (shortest
// first, capped) until verifyEntity proves one. Slug fallback
// is "product" when the name slugifies to nothing (e.g. a
// Bangla-only name), keeping the id-only shape resolvable.
const productSlug = (name) => {
  const slug = slugSubName(name).slice(0, 80).replace(/-+$/, "");
  return slug || "product";
};
const productPath = (name, id) =>
  `/product/${productSlug(name)}-${encodeURIComponent(String(id))}`;
const PRODUCT_UUID_TAIL =
  /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
// Resolve a /product/<segment> segment to {id, verdict}. Verdict
// "bogus" only when every candidate is proven absent; a backend
// error on any candidate downgrades to "error" (fail-closed
// noindex shell, never a hard 404 for a maybe-real product).
const productSegmentCache = new Map();
const productSegmentInflight = new Map();
async function resolveProductSegment(segment) {
  if (!segment || segment.length > 220) {
    return { id: null, verdict: { state: "bogus", name: null } };
  }
  const cached = productSegmentCache.get(segment);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (productSegmentInflight.has(segment)) {
    return productSegmentInflight.get(segment);
  }
  const promise = resolveProductSegmentUncached(segment)
    .then((result) => {
      if (productSegmentCache.size >= 500) productSegmentCache.clear();
      productSegmentCache.set(segment, {
        result,
        expires:
          Date.now() +
          (result.verdict.state === "valid"
            ? 300_000
            : result.verdict.state === "bogus"
              ? 600_000
              : 15_000),
      });
      return result;
    })
    .finally(() => productSegmentInflight.delete(segment));
  productSegmentInflight.set(segment, promise);
  return promise;
}
async function resolveProductSegmentUncached(segment) {
  const uuid = segment.match(PRODUCT_UUID_TAIL)?.[1];
  let candidates;
  if (uuid) {
    candidates = [uuid];
  } else if (!segment.includes("-")) {
    candidates = [segment];
  } else {
    const parts = segment.split("-").filter(Boolean);
    candidates = [];
    // Shortest suffix first: catalogue ids are short ("p-plain")
    // next to multi-word name slugs, so the hit is usually early.
    for (let take = 1; take <= Math.min(parts.length, 8); take += 1) {
      candidates.push(parts.slice(-take).join("-"));
    }
  }
  // Scan 2026-12-18 (Node P2): candidates were probed
  // SEQUENTIALLY at an 800 ms timeout each — one bogus slug
  // parked the request ~6.4 s and amplified into 8 backend
  // hits, repeatable at will. Probe in parallel (loopback
  // SQLite; each verdict is cached/single-flighted above) so
  // worst case is one timeout, and the segment-level negative
  // cache makes repeats free for 10 min. Shortest-suffix-first
  // priority is preserved when several candidates are valid.
  const verdicts = await Promise.all(
    candidates.map((id) => verifyEntity("product", id)),
  );
  let sawError = false;
  for (let i = 0; i < candidates.length; i += 1) {
    if (verdicts[i].state === "valid") {
      return { id: candidates[i], verdict: verdicts[i] };
    }
    if (verdicts[i].state === "error") sawError = true;
  }
  return {
    id: candidates[candidates.length - 1] ?? null,
    verdict: { state: sawError ? "error" : "bogus", name: null },
  };
}
// Council Loop 35 (E5 P1): only 25 of the taxonomy departments
// have a /w/wholesale-<slug>.html shell; the other 10 stocked
// wholesale-cat views canonicalised to a 404 shell (Loop 34
// overshoot). Canonicalise to the shell ONLY when the file
// exists on disk, else self-canonicalise the wholesale-cat URL.
// Read from disk (30 s cache) so generating a shell later
// flips its canonical automatically, no code edit.
let wholesaleShellCache = { checkedAt: 0, slugs: new Set() };
async function loadWholesaleShells() {
  const now = Date.now();
  if (now - wholesaleShellCache.checkedAt < 30_000) {
    return wholesaleShellCache.slugs;
  }
  try {
    const files = await readdir(resolve(root, "w"));
    const slugs = new Set(
      files
        .map((file) => file.match(/^wholesale-([\w-]+)\.html$/)?.[1])
        .filter(Boolean),
    );
    wholesaleShellCache = { checkedAt: now, slugs };
  } catch {
    wholesaleShellCache = { checkedAt: now, slugs: wholesaleShellCache.slugs };
  }
  return wholesaleShellCache.slugs;
}
function setRobotsNoindex(html) {
  if (/<meta[^>]*name="robots"[^>]*>/.test(html)) {
    return setHeadTag(
      html,
      /<meta[^>]*name="robots"[^>]*>/,
      metaTag("name", "robots", "noindex, follow"),
    );
  }
  return html.replace(
    "</head>",
    () => `    <meta name="robots" content="noindex, follow" />\n  </head>`,
  );
}
function setTitleAndDesc(html, title, desc) {
  let out = html;
  if (title) {
    out = setHeadTag(
      out,
      /<title>[^<]*<\/title>/,
      `<title>${escapeAttr(title)}</title>`,
    );
    out = setHeadTag(
      out,
      /<meta[^>]*property="og:title"[^>]*>/,
      metaTag("property", "og:title", title),
    );
  }
  if (desc) {
    out = setHeadTag(
      out,
      /<meta[^>]*name="description"[^>]*>/,
      metaTag("name", "description", desc),
    );
    out = setHeadTag(
      out,
      /<meta[^>]*property="og:description"[^>]*>/,
      metaTag("property", "og:description", desc),
    );
  }
  return out;
}
async function injectCommerceMeta(html, request, url) {
  const origin = siteOrigin(request);
  const view = url.searchParams.get("view") || "";
  const langParam = url.searchParams.get("lang");
  const explicitLang =
    langParam === "en" || langParam === "bn" ? langParam : null;
  const bn = explicitLang === "bn";
  // Council Loop 31 (E5-31-2): a param entity (help article /
  // product / store) is indexable only once proven to exist —
  // help against the shipped ARTICLES list, product/store
  // against the backend (verifyEntity, fail-closed on error).
  // Bogus/unverifiable entities keep the shell's noindex and
  // canonicalise to their parent listing, hreflang dropped.
  let entity = null; // {state, name, parent, jsCond}
  if (view === "help" && url.searchParams.get("article")) {
    const article = url.searchParams.get("article");
    const { articles } = await loadMetaData();
    const known = articles.get(article);
    entity = {
      state: known ? "valid" : "bogus",
      name: known ? (bn ? known.bn : known.en) : null,
      parent: "/commerce.html?view=help",
      jsCond: `(view === "help" && q.get("article") === ${jsStringLiteral(article)})`,
    };
  } else if (view === "product" && url.searchParams.get("id")) {
    const id = url.searchParams.get("id");
    const verdict = await verifyEntity("product", id);
    entity = {
      ...verdict,
      parent: "/commerce.html?view=categories",
      jsCond: `(view === "product" && q.get("id") === ${jsStringLiteral(id)})`,
    };
  } else if (
    view === "store" &&
    (url.searchParams.get("id") || url.searchParams.get("slug"))
  ) {
    const id = url.searchParams.get("id") || url.searchParams.get("slug");
    const verdict = await verifyEntity("store", id);
    entity = {
      ...verdict,
      parent: "/commerce.html?view=store",
      jsCond: `(view === "store" && (q.get("id") || q.get("slug")) === ${jsStringLiteral(id)})`,
    };
  } else if (view === "product") {
    entity = {
      state: "bogus",
      name: null,
      parent: "/commerce.html?view=categories",
      jsCond: `(view === "product" && !q.get("id"))`,
    };
  }
  // Council Loop 32 (E5-32-2): wholesale-cat/-category and
  // department are department entities, validated against the
  // same department map as /?department=. A real dept keeps its
  // param in canonical + gets a per-dept title (below); a bogus
  // or missing dept is a soft-404 (client redirects wholesale
  // to the landing / renders department-not-found) and ships
  // noindex + parent canonical like other bogus entities.
  let deptInfo = null; // {slug, en, bn} for a VALID dept view
  let deptEmpty = false; // valid dept, backend proves 0 products
  if (
    view === "wholesale-cat" ||
    view === "wholesale-category" ||
    view === "department"
  ) {
    const deptSlug =
      view === "department"
        ? url.searchParams.get("id")
        : url.searchParams.get("dept") || url.searchParams.get("category");
    const { departments } = await loadMetaData();
    const dept = deptSlug ? departments.get(deptSlug) : null;
    if (dept) {
      deptInfo = {
        slug: deptSlug,
        ...dept,
        // Loop 38 (S4): distinct Tech identity (see above).
        ...(deptSlug === "tech" ? META_TECH_IDENTITY : {}),
      };
      // Loop 32 round2 (E1 P3-1): an empty department page stays
      // usable and self-canonical but ships noindex (hreflang
      // dropped) until stocked — same rule as /?department=.
      deptEmpty = deptIsEmpty(await loadDeptCatalog(), deptSlug) === true;
    } else {
      entity = {
        state: "bogus",
        name: null,
        parent:
          view === "department"
            ? "/commerce.html?view=categories"
            : "/commerce.html?view=wholesale",
        jsCond: deptSlug
          ? view === "department"
            ? `(view === "department" && q.get("id") === ${jsStringLiteral(deptSlug)})`
            : `((view === "wholesale-cat" || view === "wholesale-category") && (q.get("dept") || q.get("category")) === ${jsStringLiteral(deptSlug)})`
          : view === "department"
            ? `(view === "department" && !q.get("id"))`
            : `((view === "wholesale-cat" || view === "wholesale-category") && !q.get("dept") && !q.get("category"))`,
      };
    }
  }
  const entityBad = entity !== null && entity.state !== "valid";
  const notFound = !META_KNOWN_VIEWS.has(view) || entityBad;
  // Loop 34: not-applicable / coupon-off help articles (valid
  // article, deliberately deindexed — see the set above).
  const articleNoindex =
    view === "help" &&
    entity?.state === "valid" &&
    META_NOINDEX_HELP_ARTICLES.has(url.searchParams.get("article"));
  // Loop 35 (E5 P2): the demo store is not a real storefront —
  // noindex + self-canonical (and out of the sitemap, see
  // sendSitemap) until real stores exist. Page stays usable.
  // Batch A #7: same verdict for [DEMO] products (and products
  // owned by the demo store), whatever slug/name spelling the
  // backend currently uses for that store.
  const demoStore =
    view === "store" &&
    entity?.state === "valid" &&
    (isDemoStoreIdentity(
      url.searchParams.get("id") || url.searchParams.get("slug"),
      entity.name,
    ) ||
      isDemoStoreIdentity(entity.slug, entity.name));
  const demoProduct =
    view === "product" &&
    entity?.state === "valid" &&
    (isDemoProductName(entity.name) ||
      isDemoStoreIdentity(
        entity.product?.storeSlug,
        entity.product?.storeName,
      ));
  const demoEntity = demoStore || demoProduct;
  // Council Loop 37 (S2, E5 P3): filter/pagination params on
  // commerce views (view=categories&q=x, view=wholesale&min=5,
  // view=help&article=track&q=x, view=superdeals&page=2, …)
  // shipped indexable + full hreflang while canonicalising to
  // the clean view. Same rule as home: any non-empty
  // FILTER_NOINDEX_PARAMS value -> noindex, hreflang dropped,
  // canonical still the clean view/dept landing (below).
  // Plain product/help/wholesale/department views (identity
  // params only) are unaffected. Gated/unknown views keep
  // their existing home canonical — filterOnlyNoindex is the
  // subset whose canonical moves to the clean base.
  const filterNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  const gated = META_GATED_VIEWS.has(view);
  const filterOnlyNoindex = filterNoindex && !notFound && !gated;
  const noindex =
    notFound ||
    gated ||
    deptEmpty ||
    articleNoindex ||
    demoEntity ||
    filterNoindex;
  // Council Loop 32 (E5-32-1): params are view-scoped in the
  // canonical keep-list. `id` used to be kept for EVERY view, so
  // view=categories&id=<anything> minted unbounded indexable
  // self-canonical duplicates; now id survives only where it
  // identifies the page (product/store/department), article
  // only on help, slug only on store. Stray params canonicalise
  // away to the clean view URL (still indexable, no duplicate).
  // Wholesale dept views normalise to view=wholesale-cat&dept=
  // (the form in-page links use) from either view/param alias.
  const keep = [];
  if (deptInfo && view !== "department") {
    keep.push("view=wholesale-cat", `dept=${encodeURIComponent(deptInfo.slug)}`);
  } else {
    for (const key of ["view", "id", "article", "slug"]) {
      if (key === "article" && view !== "help") continue;
      if (
        key === "id" &&
        view !== "product" &&
        view !== "store" &&
        view !== "department"
      ) {
        continue;
      }
      if (key === "slug" && (view !== "store" || url.searchParams.get("id"))) {
        continue;
      }
      const value = url.searchParams.get(key);
      if (value) keep.push(`${key}=${encodeURIComponent(value)}`);
    }
  }
  // Loop 32 round2 (E1 P2-1): view=superdeals is the same
  // listing as /?department=deals (suite.js searchPage with
  // department=deals) and no nav link reaches it — deals is
  // the one canonical, this view canonicalises (and hreflangs)
  // to it, staying fully usable and indexable-follow.
  // Council Loop 34 (E5 P1): department + wholesale-cat are
  // duplicate surfaces of the sitemap landings — commerce
  // view=department&id=X canonicalises (and hreflangs) to
  // /?department=X, view=wholesale-cat/-category&dept=X to
  // /w/wholesale-X.html, exactly like superdeals -> deals.
  // Rendering/title/description are unchanged; the page stays
  // fully usable. Empty departments keep their noindex +
  // dropped hreflang, canonical still naming the preferred
  // surface. Bogus departments never reach here (deptInfo
  // null, entityBad parent canonical below).
  // Loop 35 (E5 P1/P3): wholesale-cat canonicalises to its /w/
  // shell only when that shell file exists; the 10 shell-less
  // stocked departments self-canonicalise instead of pointing
  // at a 404.
  // Council Loop 37 (S7): department tech self-canonicalises
  // again (Loop 35 pointed it at electronics). Verified
  // counts: ?department=tech renders 8 products (category
  // tech only) while the electronics alias landing renders
  // 13 (tech 8 + phones 1 + computers 4 + gaming 0) — the
  // canonical named a page with different content. Canonical
  // must match content; the duplicate "Electronics"
  // title/desc pair remains (taxonomy naming, FE-owned).
  const wholesaleShells = await loadWholesaleShells();
  const deptCanonicalBase = deptInfo
    ? view === "department"
      ? `/?department=${encodeURIComponent(deptInfo.slug)}`
      : wholesaleShells.has(deptInfo.slug)
        ? `/w/wholesale-${encodeURIComponent(deptInfo.slug)}.html`
        : null
    : null;
  // Product name URLs (2026-12-16): a backend-proven product
  // canonicalises (and hreflangs/OGs/breadcrumbs/JSON-LD-offers,
  // all of which derive from base/canonical below) to its
  // /product/<slug>-<id> URL, whichever spelling was requested.
  // Bogus/unverifiable products keep the parent-listing verdict
  // via entityBad below, exactly as before.
  const productBase =
    view === "product" && entity?.state === "valid" && url.searchParams.get("id")
      ? productPath(entity.name, url.searchParams.get("id"))
      : null;
  // Scan 2026-12-18 (SEO P2): store id- and slug-spellings were
  // both self-canonical indexable duplicates. A backend-proven
  // store canonicalises to the slug form (the sitemap form)
  // whichever spelling was requested.
  const storeBase =
    view === "store" && entity?.state === "valid" && entity.slug
      ? `/commerce.html?view=store&slug=${encodeURIComponent(entity.slug)}`
      : null;
  const base =
    view === "superdeals"
      ? "/?department=deals"
      : (productBase ??
        storeBase ??
        deptCanonicalBase ??
        `/commerce.html${keep.length ? `?${keep.join("&")}` : ""}`);
  const withLang = (lang) =>
    `${base}${base.includes("?") ? "&" : "?"}lang=${lang}`;
  // Loop 30 round3, mirroring injectHomeMeta/FE-1: EN is the
  // default/x-default, so an explicit ?lang=en on any indexable
  // commerce view canonicalises to the bare keep-list base (og:url
  // mirrors canonical via setCanonicalAndAlternates) — only BN
  // keeps ?lang=bn. hreflang en still points at ?lang=en below so
  // that alternate really renders EN (persist + strip client-side).
  // Loop 31: bogus entities canonicalise to the parent listing
  // (BN keeps ?lang=bn there too); gated/unknown views still
  // canonicalise home.
  const canonical = entityBad
    ? origin + entity.parent + (bn ? "&lang=bn" : "")
    : noindex &&
        !deptEmpty &&
        !articleNoindex &&
        !demoEntity &&
        !filterOnlyNoindex
      ? `${origin}/`
      : origin + (bn ? withLang("bn") : base);
  let desc = (META_DESC[view] ?? META_GENERIC_DESC)[bn ? 1 : 0];
  let title = null;
  if (entity?.state === "valid" && entity.name) {
    // Distinct per-entity title/description for scrapers; the
    // rendered page sets its own (help.js/suite.js/storefront).
    const short =
      entity.name.length > 110
        ? `${entity.name.slice(0, 107)}…`
        : entity.name;
    title = `${short} · ${bn ? "নুক মার্কেট" : "Nook Market"}`;
    if (view === "help") {
      desc = bn
        ? `${entity.name} — Nook Market সহায়তা কেন্দ্র।`
        : `${entity.name} — Nook Market Help Center.`;
    } else if (view === "product") {
      // Loop 36 (E5 P2): meta/og description never carries the
      // catalogue provenance sentence (see
      // stripCatalogueProvenance) — defensive here, since this
      // desc is synthesised from the name, not the stored
      // description the JSON-LD below strips.
      desc = stripCatalogueProvenance(
        bn
          ? `${short} — Nook Market-এ কিনুন, বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।`
          : `${short} — buy on Nook Market, a marketplace for Bangladesh. Prices are shown in taka (BDT).`,
      );
    } else if (view === "store") {
      desc = bn
        ? `${short} — Nook Market-এর একটি দোকান, বাংলাদেশের একটি মার্কেটপ্লেস।`
        : `${short} — a store on Nook Market, a marketplace for Bangladesh.`;
    }
  } else if (deptInfo) {
    // Loop 32 (E5-32-2): distinct per-department title/desc,
    // mirroring the /w/ shells (wholesale) and /?department=
    // landings (department).
    const name = bn ? deptInfo.bn : deptInfo.en;
    if (view === "department") {
      title = bn ? `${name} · নুক মার্কেট` : `${name} · Nook Market`;
      desc = bn
        ? `Nook Market-এ ${name} কিনুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।`
        : `Shop ${name} on Nook Market — a marketplace for Bangladesh. Prices are shown in taka (BDT).`;
    } else {
      title = bn ? `${name} পাইকারি · নুক মার্কেট` : `${name} Wholesale · Nook Market`;
      desc = bn
        ? `${name} পাইকারি Nook Market-এ — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা। দাম টাকায় (BDT) দেখানো হয়।`
        : `${name} wholesale on Nook Market — volume pricing and supplier listings for Bangladesh. Prices are shown in taka (BDT).`;
    }
  } else {
    const titlePair = META_TITLE[view];
    const viewTitle = titlePair ? titlePair[bn ? 1 : 0] : null;
    if (viewTitle) {
      title = `${viewTitle} · ${bn ? "নুক মার্কেট" : "Nook Market"}`;
    }
  }
  let out = setTitleAndDesc(html, title, desc);
  // Indexable views must not ship the static fail-closed noindex;
  // gated/unknown/bogus-entity views keep it.
  if (!noindex) {
    out = setHeadTag(out, /<meta[^>]*name="robots"[^>]*>\s*/, "");
  } else {
    out = setRobotsNoindex(out);
  }
  out = setCanonicalAndAlternates(
    out,
    canonical,
    noindex
      ? null
      : {
          en: origin + withLang("en"),
          bn: origin + withLang("bn"),
          "x-default": origin + base,
        },
  );
  if (entityBad) {
    // The commerce head script's syncMeta would otherwise lift
    // this noindex pre-paint (it only learns bogus product/help
    // after paint, and bogus store never). Patch its not-found
    // verdict + canonical for THIS entity only — the condition
    // re-checks the live query, so SPA navigation away from the
    // bogus URL restores normal syncMeta behaviour. If the
    // script has drifted, the static head above still stands.
    const parentLang = entity.parent.includes("?") ? "&lang=bn" : "?lang=bn";
    // Function replacers: jsCond embeds the raw param, whose
    // $-sequences must not be read as replacement patterns.
    const notFoundPatch =
      `var notFound = ${entity.jsCond} || knownViews.indexOf(view) === -1`;
    const pathPatch =
      `var path = siteOrigin + (noindex ? (${entity.jsCond} ? ${jsStringLiteral(entity.parent)} + (canonLang === "bn" ? ${jsStringLiteral(parentLang)} : "") : "/") : (canonLang ? withLang(canonLang) : base));`;
    out = out
      .replace(
        "var notFound = knownViews.indexOf(view) === -1",
        () => notFoundPatch,
      )
      .replace(
        'var path = siteOrigin + (noindex ? "/" : (canonLang ? withLang(canonLang) : base));',
        () => pathPatch,
      );
  }
  // Council Loop 32 (E5-32-1/2/4 rendered half): commerce.html
  // is not edited here, so patch its syncMeta to the same
  // verdicts the static head above ships — view-scoped keep-list
  // (id only product/store/department, slug kept for store,
  // wholesale normalised to view=wholesale-cat&dept=) and
  // explicit ?lang=en canonicalising bare instead of re-minting
  // &lang=en. Anchors are exact strings; if the shell drifts a
  // patch simply does not land and the static head still stands.
  out = out
    .replace(
      `["view", "id", "article"].forEach(function (k) {
              if (k === "article" && view !== "help") return;`,
      () =>
        `["view", "id", "article", "slug"].forEach(function (k) {
              if (k === "article" && view !== "help") return;
              if (k === "id" && view !== "product" && view !== "store" && view !== "department") return;
              if (k === "slug" && (view !== "store" || q.get("id"))) return;`,
    )
    .replace(
      'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");',
      () =>
        'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");' +
        '\n            if ((view === "wholesale-cat" || view === "wholesale-category") && (q.get("dept") || q.get("category"))) base = "/commerce.html?view=wholesale-cat&dept=" + encodeURIComponent(q.get("dept") || q.get("category"));' +
        // Loop 32 round2: superdeals canonical/hreflang = deals.
        '\n            if (view === "superdeals") base = "/?department=deals";' +
        // Loop 34 rendered half: department/wholesale-cat
        // canonicalise to the sitemap surfaces (static half
        // above). Generic (SPA navigation into these views
        // gets the same verdict); a bogus dept still ships
        // noindex + parent path via the entityBad patch, and
        // an empty dept keeps noindex via the pin below.
        // Loop 37 rendered half: tech self-canonical (S7, see
        // deptCanonicalBase above); wholesale-cat -> /w/ shell
        // only for slugs whose shell
        // file exists (embedded list), else self-canonical.
        '\n            if (view === "department" && q.get("id")) base = "/?department=" + encodeURIComponent(q.get("id"));' +
        `\n            if ((view === "wholesale-cat" || view === "wholesale-category") && (q.get("dept") || q.get("category")) && ${jsonForInlineScript([...wholesaleShells])}.indexOf(q.get("dept") || q.get("category")) !== -1) base = "/w/wholesale-" + encodeURIComponent(q.get("dept") || q.get("category")) + ".html";`,
    )
    // Loop 34: withLang keyed "&" off keep.length — wrong for
    // the /w/wholesale-*.html base (no query yet) now that
    // wholesale-cat canonicalises there. Key off the base.
    .replace(
      'return base + (keep.length ? "&" : "?") + "lang=" + lang;',
      () => 'return base + (base.indexOf("?") === -1 ? "?" : "&") + "lang=" + lang;',
    )
    // Loop 34 rendered half: syncMeta rewrote og/twitter:image
    // back to the favicon pre-paint, undoing injectSharedMeta.
    .replace(
      'set(\'meta[property="og:image"]\', "content", siteOrigin + "/favicon.ico");',
      () => 'set(\'meta[property="og:image"]\', "content", siteOrigin + "/icons/og-image.png");',
    )
    .replace(
      'set(\'meta[name="twitter:image"]\', "content", siteOrigin + "/favicon.ico");',
      () => 'set(\'meta[name="twitter:image"]\', "content", siteOrigin + "/icons/og-image.png");',
    )
    .replace(
      "var canonLang = explicitLang || (bn ? \"bn\" : null);",
      () =>
        'var canonLang = explicitLang === "bn" || (explicitLang !== "en" && bn) ? "bn" : null;',
    )
    // Council Loop 33 (E5-33-1 rendered half): syncMeta's own
    // metaDesc lacks the 8 views META_DESC gained above, so it
    // would overwrite the distinct static description with the
    // generic one pre-paint. Splice the same pairs in (values
    // via jsonForInlineScript — fixed strings, but the inline-
    // script escaping rule has no exceptions). Anchor is the
    // exact `var metaDesc = {` opener; if the shell drifts the
    // static head above still stands for non-JS crawlers.
    // Affiliate SEO (2026-12-16) rendered half: syncMeta's own
    // affiliate pair predates the Bangladesh title/description
    // above and would overwrite the static description pre-paint.
    // Swap that one exact pair for META_DESC.affiliate; if the
    // shell drifts the static head still stands for non-JS
    // crawlers. Canonical/OG/hreflang need no patch: the
    // canonical programme URL is this same ?view=affiliate URL.
    .replace(
      '"affiliate": ["Nook Market affiliate programme — promote products and earn commission on sales through your code.", "Nook Market অ্যাফিলিয়েট প্রোগ্রাম — পণ্য প্রচার করুন এবং আপনার কোডের মাধ্যমে বিক্রিতে কমিশন পান।"],',
      () => `"affiliate": ${jsonForInlineScript(META_DESC.affiliate)},`,
    )
    .replace(
      "var metaDesc = {",
      () =>
        "var metaDesc = {" +
        ["", "global", "suppliers", "samples", "trade", "store", "rfq", "compare"]
          .map(
            (key) =>
              `\n            ${jsonForInlineScript(key)}: ${jsonForInlineScript(META_DESC[key])},`,
          )
          .join(""),
    );
  if (productBase) {
    // Product name URLs rendered half: syncMeta recomputes the
    // canonical from the keep-list pre-paint and would undo the
    // slug canonical above. Pin the base for THIS product only,
    // and only while the live pathname is the pretty URL — SPA
    // navigation to another product/view (commerce.html query
    // routing) must not inherit this product's canonical.
    out = out.replace(
      'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");',
      () =>
        'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");' +
        `\n            if (view === "product" && q.get("id") === ${jsStringLiteral(url.searchParams.get("id"))} && location.pathname.indexOf("/product/") === 0) base = ${jsStringLiteral(productBase)};`,
    );
  }
  if (storeBase) {
    // Rendered half: syncMeta's keep-list would re-mint the
    // id-spelling canonical pre-paint. Pin the slug base for
    // THIS store only (live-query condition).
    out = out.replace(
      'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");',
      () =>
        'var base = "/commerce.html" + (keep.length ? "?" + keep.join("&") : "");' +
        `\n            if (view === "store" && (q.get("id") || q.get("slug")) === ${jsStringLiteral(url.searchParams.get("id") || url.searchParams.get("slug"))}) base = ${jsStringLiteral(storeBase)};`,
    );
  }
  if (
    view === "product" &&
    url.searchParams.get("id") &&
    /^\/(?:product|p)\//.test(url.pathname)
  ) {
    // Pretty-URL boot: suite.js / affiliate-track.js route off
    // ?view=product&id= (and ?ref= for attribution), none of
    // which the pretty path carries. Add view/id to the query
    // via replaceState as the FIRST head script — before
    // commerce.html's lang-strip/syncMeta script and every
    // module — preserving the pathname and every other param
    // (ref/aff/mode/lang/utm) byte-for-byte, so affiliate
    // tracking and bulk mode behave exactly as on the legacy
    // URL. The visible URL stays /product/<slug>-<id>?ref=...
    const bootId = jsStringLiteral(url.searchParams.get("id"));
    const boot =
      `<script>(function(){try{var u=new URL(location.href);` +
      `if(u.searchParams.get("view")!=="product"||u.searchParams.get("id")!==${bootId}){` +
      `u.searchParams.set("view","product");u.searchParams.set("id",${bootId});` +
      `history.replaceState(null,"",u.pathname+u.search+u.hash);}}catch(e){}})();</script>`;
    out = out.replace(/<head[^>]*>/, (m) => `${m}\n    ${boot}`);
  }
  {
    // Loop 32 round2 rendered half: syncMeta would lift the
    // empty-department noindex pre-paint. Pin noindex for THIS
    // dept only (live-query condition, SPA nav away restores
    // normal verdicts) while keeping the canonical base.
    // Loop 34: same pin for a noindex help article.
    // Council Loop 37 (S2) rendered half: the filter-param
    // rule is pinned unconditionally (live-query condition,
    // gated/unknown views excluded so their home canonical
    // stands) — syncMeta would otherwise lift the static
    // filter noindex pre-paint, and SPA navigation into a
    // filtered view now gets the same verdict as a fresh
    // load. Param list is spliced via jsonForInlineScript.
    const conds = [
      `(!notFound && gatedViews.indexOf(view) === -1 && ${jsonForInlineScript(FILTER_NOINDEX_PARAMS)}.some(function (k) { return (q.get(k) || "").trim() !== ""; }))`,
    ];
    if (demoEntity) {
      conds.push(
        view === "product"
          ? `(view === "product" && q.get("id") === ${jsStringLiteral(url.searchParams.get("id"))})`
          : `(view === "store" && (q.get("id") || q.get("slug")) === ${jsStringLiteral(url.searchParams.get("id") || url.searchParams.get("slug"))})`,
      );
    } else if (articleNoindex) {
      conds.push(
        `(view === "help" && q.get("article") === ${jsStringLiteral(url.searchParams.get("article"))})`,
      );
    } else if (deptEmpty && deptInfo) {
      conds.push(
        view === "department"
          ? `(view === "department" && q.get("id") === ${jsStringLiteral(deptInfo.slug)})`
          : `((view === "wholesale-cat" || view === "wholesale-category") && (q.get("dept") || q.get("category")) === ${jsStringLiteral(deptInfo.slug)})`,
      );
    }
    const cond = `(${conds.join(" || ")})`;
    out = out
      .replace(
        "var noindex = notFound || gatedViews.indexOf(view) !== -1;",
        () =>
          `var noindex = notFound || gatedViews.indexOf(view) !== -1 || ${cond};`,
      )
      .replace(
        'var path = siteOrigin + (noindex ? "/" : (canonLang ? withLang(canonLang) : base));',
        () =>
          `var path = siteOrigin + (noindex && !${cond} ? "/" : (canonLang ? withLang(canonLang) : base));`,
      );
  }
  if (deptInfo?.slug === "tech") {
    // Loop 38 (S4) rendered pin (see techIdentityPinScript).
    const script = techIdentityPinScript(
      `(function(){var q=new URLSearchParams(location.search);var v=q.get("view");return (v==="department"&&q.get("id")==="tech")||((v==="wholesale-cat"||v==="wholesale-category")&&(q.get("dept")||q.get("category"))==="tech");})()`,
    );
    out = out.replace("</head>", () => `    ${script}\n  </head>`);
  }
  out = injectSharedMeta(out, origin, bn);
  // Council Loop 35 (E5 P2): a valid product gets Product
  // structured data + og:type=product + its own photo as
  // og/twitter:image, instead of the generic Organization graph
  // + brand card every one of the 725 sitemap products shipped.
  // Applied AFTER injectSharedMeta (which stamps the brand
  // image); the rendered syncMeta og:image lines are patched to
  // the same conditional so pre-paint JS does not undo it.
  // Image URL is validated: same-origin path or http(s) only —
  // a seller-supplied javascript:/data: value never reaches a
  // meta content or JSON-LD. Price/stock validated as numbers;
  // no rating/condition invented.
  if (view === "product" && entity?.state === "valid" && entity.product && !demoProduct) {
    const product = entity.product;
    const rawImage =
      typeof product.image === "string" ? product.image.trim() : "";
    const imageUrl = rawImage.startsWith("/")
      ? origin + rawImage
      : /^https?:\/\/[^\s"'<>]+$/i.test(rawImage)
        ? rawImage
        : null;
    const price = Number(product.price);
    const hasPrice = Number.isFinite(price) && price >= 0;
    out = setHeadTag(
      out,
      /<meta[^>]*property="og:type"[^>]*>/,
      metaTag("property", "og:type", "product"),
    );
    if (imageUrl) {
      out = setHeadTag(
        out,
        /<meta[^>]*property="og:image"[^>]*>/,
        metaTag("property", "og:image", imageUrl),
      );
      // Brand-card dimensions/type no longer describe this image.
      out = out.replace(
        /\s*<meta property="og:image:(?:width|height|type)"[^>]*>/g,
        "",
      );
      out = setHeadTag(
        out,
        /<meta[^>]*name="twitter:image"[^>]*>/,
        metaTag("name", "twitter:image", imageUrl),
      );
      // Loop 41 round 2: the share image is now the product
      // photo, so its alt is the product name, not the brand
      // logo injectSharedMeta stamped. (No photo -> brand card
      // + logo alt stand.)
      if (/property="og:image:alt"/.test(out)) {
        out = setHeadTag(
          out,
          /<meta[^>]*property="og:image:alt"[^>]*>/,
          metaTag("property", "og:image:alt", entity.name),
        );
      } else {
        out = out.replace(
          /(<meta[^>]*property="og:image"[^>]*>)/,
          (m) =>
            `${m}\n    ${metaTag("property", "og:image:alt", entity.name)}`,
        );
      }
      // Council Loop 36 (E8 P2 cheap win): preload the hero
      // image (same URL as og:image) so the browser fetches it
      // during head parse instead of after the detail API
      // round-trip that renders the PDP <img>. href goes
      // through escapeAttr — the same attribute-escaping
      // standard as every other injected head tag (Loop 32
      // reflected-XSS audit); a quote/</> in a seller-supplied
      // image path can never break out of the attribute.
      // Council Loop 37 (S6, E8 P2): fetchpriority="high" so
      // the preload competes at the same priority as the
      // rendered hero <img fetchpriority=high> instead of
      // starting as an auto-priority fetch the img then
      // duplicates. (Reuse also needs the uploads Vary trim
      // in proxyUpload — see there.)
      out = out.replace(
        "</head>",
        () =>
          `    <link rel="preload" as="image" fetchpriority="high" href="${escapeAttr(imageUrl)}" />\n  </head>`,
      );
      const cond = `(view === "product" && q.get("id") === ${jsStringLiteral(url.searchParams.get("id"))})`;
      out = out
        .replace(
          'set(\'meta[property="og:image"]\', "content", siteOrigin + "/icons/og-image.png");',
          () =>
            `set('meta[property="og:image"]', "content", ${cond} ? ${jsStringLiteral(imageUrl)} : siteOrigin + "/icons/og-image.png");`,
        )
        .replace(
          'set(\'meta[name="twitter:image"]\', "content", siteOrigin + "/icons/og-image.png");',
          () =>
            `set('meta[name="twitter:image"]', "content", ${cond} ? ${jsStringLiteral(imageUrl)} : siteOrigin + "/icons/og-image.png");`,
        )
        .replace(
          'set(\'meta[property="og:locale"]\', "content", bn ? "bn_BD" : "en_US");',
          () =>
            `set('meta[property="og:type"]', "content", ${cond} ? "product" : "website");\n            set('meta[property="og:locale"]', "content", bn ? "bn_BD" : "en_US");`,
        );
    }
    // Loop 36 (E5 P2): strip the catalogue provenance
    // sentence from the structured-data description; if
    // nothing else remains, omit the field rather than ship
    // an empty/provenance-only description.
    const ldDescription =
      typeof product.description === "string"
        ? stripCatalogueProvenance(product.description).slice(0, 500)
        : "";
    const ld = jsonForInlineScript({
      "@context": "https://schema.org",
      "@type": "Product",
      name: entity.name,
      ...(imageUrl ? { image: [imageUrl] } : {}),
      ...(ldDescription ? { description: ldDescription } : {}),
      sku: url.searchParams.get("id"),
      ...(typeof product.brand === "string" && product.brand.trim()
        ? { brand: { "@type": "Brand", name: product.brand.trim() } }
        : {}),
      ...(hasPrice
        ? {
            offers: {
              "@type": "Offer",
              url: canonical,
              priceCurrency: "BDT",
              price,
              availability:
                Number(product.stock) > 0
                  ? "https://schema.org/InStock"
                  : "https://schema.org/OutOfStock",
            },
          }
        : {}),
    });
    out = out.replace(
      "</head>",
      () => `    <script type="application/ld+json">${ld}</script>\n  </head>`,
    );
  }
  if (demoEntity) {
    // Rendered half vs storefront.js syncStoreMeta / PDP meta: it
    // treats the demo store/product as valid and removes the
    // robots meta + re-adds hreflang on title/lang changes.
    // Re-assert noindex (state-checked, so the observer cannot
    // loop) while the live URL is still this demo entity.
    const demoCheck =
      view === "product"
        ? `q.get("view")!=="product"||q.get("id")!==${jsStringLiteral(url.searchParams.get("id"))}`
        : `q.get("view")!=="store"||(q.get("id")||q.get("slug"))!==${jsStringLiteral(url.searchParams.get("id") || url.searchParams.get("slug"))}`;
    const script =
      `<script>(function(){try{var apply=function(){` +
      `var q=new URLSearchParams(location.search);` +
      `if(${demoCheck})return;` +
      `var r=document.querySelector('meta[name="robots"]');` +
      `if(!r){r=document.createElement("meta");r.setAttribute("name","robots");document.head.appendChild(r);}` +
      `if(r.getAttribute("content")!=="noindex, follow")r.setAttribute("content","noindex, follow");` +
      `document.querySelectorAll('link[rel="alternate"][hreflang]').forEach(function(l){l.remove();});};` +
      `apply();document.addEventListener("DOMContentLoaded",apply);` +
      `if(window.MutationObserver){new MutationObserver(apply).observe(document.head,{childList:true});` +
      `var t=document.querySelector("title");if(t)new MutationObserver(apply).observe(t,{childList:true});}` +
      `}catch(e){}})();</script>`;
    out = out.replace("</head>", () => `    ${script}\n  </head>`);
  }

  // Council Loop 39 FE-4 (E5 schema opportunity): BreadcrumbList
  // mirroring the visible crumb (suite.js crumb()/pkfCrumb(),
  // contact.js, help.js crumbHTML) + FAQPage where the page is
  // visible Q&A (returns-policy FAQ section; help articles whose
  // title is a question, answer = rendered body). Indexable
  // views only — gated/filtered/bogus/demo pages get no schema.
  // Names are the rendered EN/BN strings; item URLs are the
  // canonical/language forms of the crumb links.
  if (!noindex) {
    const meta = await loadMetaData();
    const langPath = (path) =>
      origin + path + (bn ? (path.includes("?") ? "&" : "?") + "lang=bn" : "");
    const homeItem = [bn ? "হোম" : "Home", langPath("/")];
    const titleName = (viewKey) => {
      const pair = META_TITLE[viewKey];
      return pair ? pair[bn ? 1 : 0] : null;
    };
    let crumbs = null;
    let faq = null;
    if (view === "help" && entity?.state === "valid") {
      const article = meta.articles.get(url.searchParams.get("article"));
      if (article?.group) {
        crumbs = [
          [bn ? "সহায়তা কেন্দ্র" : "Help Center", langPath("/commerce.html?view=help")],
          [
            bn ? (meta.labels.get(article.group) ?? article.group) : article.group,
            langPath("/commerce.html?view=help&section=index"),
          ],
          [entity.name, canonical],
        ];
      }
      if (article?.body && article.en.trim().endsWith("?")) {
        faq = faqLd([
          [
            entity.name,
            stripHtmlText(bn ? (article.bodyBn ?? article.body) : article.body),
          ],
        ]);
      }
    } else if (view === "product" && entity?.state === "valid") {
      const category = entity.product?.category;
      const dept = category ? meta.departments.get(category) : null;
      crumbs = dept
        ? [
            homeItem,
            [
              bn ? dept.bn : category === "tech" ? "Tech" : dept.en,
              langPath(`/?department=${encodeURIComponent(category)}`),
            ],
            [entity.name, canonical],
          ]
        : [homeItem, [entity.name, canonical]];
    } else if (deptInfo && view === "department") {
      const categoryName = bn
        ? deptInfo.bn
        : deptInfo.slug === "tech"
          ? "Tech"
          : deptInfo.en;
      const deptLabel = bn
        ? deptInfo.bn
        : deptInfo.slug === "tech"
          ? "Tech"
          : (meta.aeLabels.get(deptInfo.slug) ?? deptInfo.en);
      crumbs =
        categoryName === deptLabel
          ? [homeItem, [deptLabel, canonical]]
          : [
              homeItem,
              [categoryName, langPath("/commerce.html?view=categories")],
              [deptLabel, canonical],
            ];
    } else if (deptInfo) {
      const aeLabel = meta.aeLabels.get(deptInfo.slug) ?? deptInfo.en;
      crumbs = [
        homeItem,
        [bn ? "পাইকারি" : "Wholesale", langPath("/commerce.html?view=wholesale")],
        [bn ? (meta.labels.get(aeLabel) ?? deptInfo.bn) : aeLabel, canonical],
      ];
    } else if (view === "store" && entity?.state === "valid") {
      crumbs = [
        homeItem,
        [
          bn ? (meta.labels.get("Suppliers") ?? "Suppliers") : "Suppliers",
          langPath("/commerce.html?view=suppliers"),
        ],
        [entity.name, canonical],
      ];
    } else if (view === "contact") {
      crumbs = [homeItem, [bn ? "যোগাযোগ" : "Contact", canonical]];
    } else if (view === "compare") {
      crumbs = [
        homeItem,
        [bn ? (meta.labels.get("Compare") ?? "Compare") : "Compare", canonical],
      ];
    } else if (
      [
        "categories", "wholesale", "global", "suppliers", "samples",
        "trade", "rfq", "protection", "returns-policy", "ipr",
        "transparency", "affiliate", "superdeals",
      ].includes(view)
    ) {
      const name =
        view === "affiliate"
          ? AFFILIATE_PROGRAMME_COPY[bn ? "bn" : "en"].crumb
          : titleName(view);
      if (name) crumbs = [homeItem, [name, canonical]];
      if (view === "returns-policy") {
        faq = faqLd(meta.returnsFaq.map((entry) => [entry.q[bn ? 1 : 0], entry.a[bn ? 1 : 0]]));
      }
      if (view === "affiliate") {
        // FAQPage matching the visible programme FAQ verbatim
        // (AFFILIATE_PROGRAMME_COPY mirrors suite.js copy).
        faq = faqLd(AFFILIATE_PROGRAMME_COPY[bn ? "bn" : "en"].faqs);
      }
    }
    out = injectLd(out, [breadcrumbLd(crumbs), faq]);
  }
  if (view === "affiliate") {
    // Affiliate SEO (2026-12-16): crawlable programme content in
    // the initial HTML. The commerce shell's #suite-main ships
    // only a loading skeleton, so non-JS crawlers saw no H1,
    // summary, steps or FAQ. Inject the same copy suite.js
    // renders (AFFILIATE_PROGRAMME_COPY) inside #suite-main;
    // suite paint replaces #suite-main innerHTML (skeleton, then
    // the live page with the register-interest form), so JS
    // readers never see duplicate content and the text cannot
    // cloak-mismatch the rendered page. Explicit ?lang=bn gets
    // the BN copy; a stored-BN reader is corrected by the JS
    // render, exactly as with the static head above.
    const copy = AFFILIATE_PROGRAMME_COPY[bn ? "bn" : "en"];
    const escText = (value) => escapeAttr(value);
    const ssr =
      `<nav class="crumb" aria-label="Breadcrumb"><a href="/">${escText(copy.home)}</a><span aria-hidden="true">›</span><span>${escText(copy.crumb)}</span></nav>` +
      `<div class="suite-heading"><div><h1>${escText(copy.h1)}</h1><p>${escText(copy.summary)}</p></div></div>` +
      `<div class="policy-body">` +
      `<section class="surface pad"><h2>${escText(copy.pilotHeading)}</h2><p>${escText(copy.pilotBody)}</p>` +
      `<p><a href="/affiliate-terms.html" style="text-decoration:underline">${escText(copy.termsLabel)}</a> · <a href="/affiliate.html">${escText(copy.dashboardLabel)}</a></p></section>` +
      `<section class="surface pad"><h2>${escText(copy.stepsHeading)}</h2><ol class="pkf-steps">` +
      copy.steps
        .map(
          ([stepTitle, stepBody]) =>
            `<li><strong>${escText(stepTitle)}</strong><span>${escText(stepBody)}</span></li>`,
        )
        .join("") +
      `</ol></section>` +
      `<section class="surface pad faq"><h2>${escText(copy.faqHeading)}</h2>` +
      copy.faqs
        .map(
          ([question, answer]) =>
            `<details><summary>${escText(question)}</summary><p>${escText(answer)}</p></details>`,
        )
        .join("") +
      `</section></div>`;
    out = out.replace(
      /(<main id="suite-main"[^>]*>)[\s\S]*?(<\/main>)/,
      (match, open, close) => `${open}${ssr}${close}`,
    );
  } else if (!noindex && !gated) {
    // Scan 2026-12-18 P1 #27 (SSR basics): product / store /
    // department / wholesale-cat / help / indexable views
    // shipped a loading skeleton with no initial H1 — 73/90
    // sitemap pages. Inject the same heading + summary the
    // client renders (entity/department/article names and the
    // meta title/description already computed above) into
    // #suite-main; suite paint replaces it, so JS readers see
    // no duplicate and non-JS crawlers get a real H1 + text.
    // Bogus/gated/filtered (noindex) views keep the skeleton.
    const escText = (value) => escapeAttr(value);
    let h1 = null;
    let summary = desc;
    let extra = "";
    if (entity?.state === "valid" && entity.name) {
      h1 = entity.name;
      if (view === "product" && entity.product) {
        const price = Number(entity.product.price);
        const bits = [];
        if (Number.isFinite(price) && price >= 0) {
          bits.push(`<p>${bn ? "দাম" : "Price"}: ৳${escText(price.toLocaleString("en-US"))}</p>`);
        }
        if (typeof entity.product.brand === "string" && entity.product.brand.trim()) {
          bits.push(`<p>${bn ? "ব্র্যান্ড" : "Brand"}: ${escText(entity.product.brand.trim())}</p>`);
        }
        const body =
          typeof entity.product.description === "string"
            ? stripCatalogueProvenance(entity.product.description).slice(0, 1000)
            : "";
        if (body) bits.push(`<p>${escText(body)}</p>`);
        extra = bits.join("");
      } else if (view === "help") {
        const article = (await loadMetaData()).articles.get(
          url.searchParams.get("article"),
        );
        const body = stripHtmlText(
          bn ? (article?.bodyBn ?? article?.body ?? "") : (article?.body ?? ""),
        ).slice(0, 2000);
        if (body) extra = `<p>${escText(body)}</p>`;
      }
    } else if (deptInfo) {
      const name = bn ? deptInfo.bn : deptInfo.en;
      h1 =
        view === "department"
          ? name
          : bn
            ? `${name} পাইকারি`
            : `${name} Wholesale`;
    } else if (META_TITLE[view]) {
      h1 = META_TITLE[view][bn ? 1 : 0];
    } else if (view === "help") {
      h1 = bn ? "সহায়তা কেন্দ্র" : "Help Center";
    }
    if (h1) {
      const ssr =
        `<div class="suite-heading"><div><h1>${escText(h1)}</h1>` +
        (summary ? `<p>${escText(summary)}</p>` : "") +
        `</div></div>${extra ? `<div class="policy-body">${extra}</div>` : ""}`;
      out = out.replace(
        /(<main id="suite-main"[^>]*>)[\s\S]*?(<\/main>)/,
        (match, open, close) => `${open}${ssr}${close}`,
      );
    }
  }
  return out;
}
async function injectHomeMeta(html, request, url) {
  const origin = siteOrigin(request);
  const langParam = url.searchParams.get("lang");
  const explicitLang =
    langParam === "en" || langParam === "bn" ? langParam : null;
  const bn = explicitLang === "bn";
  // Council Loop 31 (E5-31-1): /?department=<slug> is a sitemap
  // landing page, not a search view — a known department gets a
  // self-canonical + distinct EN/BN title/description; an unknown
  // one is a soft-404 shape and ships noindex + home canonical.
  // Loop 35 (E1 P3-N3): the client trims a padded department
  // (?department=%20electronics%20 renders Electronics) but the
  // static head canonicalised home + noindex. Trim server-side
  // so head and body agree; canonical names the clean slug.
  const deptSlug = (url.searchParams.get("department") || "").trim() || null;
  // Council Loop 37 (S7): tech self-canonical — it renders 8
  // products, the electronics alias landing 13 (tech+phones+
  // computers+gaming), so the Loop 35 tech->electronics
  // canonical named different content. See injectCommerceMeta.
  const canonSlug = deptSlug;
  // Loop 35 (E1 P3-N4): search + page>1 shipped indexable
  // (canonical home, no robots) while plain ?q= is noindex.
  // Council Loop 36 (E5 P3): that plain-?q= noindex never
  // existed server-side — the head rule keyed off department
  // only, so ?q=shoe, ?search=…, ?q=…&page=1, ?q=…&min=… and
  // bare ?min=…/ ?max=… all shipped indexable duplicates of
  // home (or of the department landing). Any non-empty
  // search/filter param now ships noindex + hreflang dropped;
  // the canonical still names home (or the department), and
  // plain home / department landings are untouched.
  // Council Loop 37 (S2, E5/E1 P3): the same class one ring
  // out — page/sort/brand/rating/seller/deal/stock/deals are
  // real client filter/pagination params whose views shipped
  // indexable + full hreflang while canonicalising home/dept
  // (hreflang advertising a non-canonical duplicate). Same
  // treatment: any non-empty value -> noindex, hreflang
  // dropped, canonical unchanged. Empty values (?page=) and
  // plain home/department/deals landings stay indexable;
  // utm_* tracking params still canonicalise clean, untouched.
  const searchPageNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  const subRaw = (url.searchParams.get("sub") || "").trim().slice(0, 80);
  let dept = null;
  let deptEmpty = false;
  let subBad = false;
  if (deptSlug || subRaw) {
    const { departments } = await loadMetaData();
    // Loop 32 round2: alias groups + deals are real landings.
    dept =
      departments.get(deptSlug) ??
      META_ALIAS_DEPARTMENTS[deptSlug] ??
      null;
    // Loop 38 (S4): distinct Tech identity (see
    // META_TECH_IDENTITY) — title/desc/JSON-LD/BN patches below
    // all derive from dept.en/dept.bn.
    if (dept && deptSlug === "tech") {
      dept = { ...dept, ...META_TECH_IDENTITY };
    }
    const catalog = await loadDeptCatalog();
    if (dept) deptEmpty = deptIsEmpty(catalog, deptSlug) === true;
    // Loop 32 round2 (E1 P3-4): a bogus ?sub= was silently
    // ignored alone (indexable home) and, with a department,
    // rendered title/H1 "zzz" while canonicalising indexable
    // to the department. It now ships noindex + canonical to
    // the department (or home) with the department/home title
    // — never the raw sub. The page itself stays usable with
    // its honest chip/notice. A real sub keeps today's
    // department canonical.
    if (subRaw) {
      subBad = subIsKnown(departments, catalog, deptSlug, subRaw) === false;
    }
  }
  const deptBad = Boolean(deptSlug) && !dept;
  // Home's head script absolutizes by blind concatenation
  // (siteOrigin + href), unlike the legal pages, which strip any
  // existing origin first — shipping absolute URLs unpatched
  // would double-prefix in every JS client. Patch the three
  // concatenations to the legal-page strip-then-prefix form, and
  // only absolutize if every patch landed; if index.html's script
  // has drifted, leave its relative URLs for the script itself
  // (today's behaviour) instead of risking a broken canonical.
  const patches = [
    [
      'l.setAttribute("href", siteOrigin + l.getAttribute("href"));',
      'l.setAttribute("href", siteOrigin + l.getAttribute("href").replace(/^https?:\\/\\/[^/]+/, ""));',
    ],
    [
      'if (m) m.setAttribute("content", siteOrigin + m.getAttribute("content"));',
      'if (m) m.setAttribute("content", siteOrigin + m.getAttribute("content").replace(/^https?:\\/\\/[^/]+/, ""));',
    ],
    [
      'if (tw) tw.setAttribute("content", siteOrigin + tw.getAttribute("content"));',
      'if (tw) tw.setAttribute("content", siteOrigin + tw.getAttribute("content").replace(/^https?:\\/\\/[^/]+/, ""));',
    ],
  ];
  let out = html;
  let patched = true;
  for (const [from, to] of patches) {
    if (!out.includes(from)) {
      patched = false;
      break;
    }
    out = out.replace(from, to);
  }
  if (!patched) out = html;
  if (dept) {
    const titleEn = `${dept.en} · Nook Market`;
    const titleBn = `${dept.bn} · নুক মার্কেট`;
    // Deals reuses the superdeals view's own description.
    const descEn =
      deptSlug === "deals"
        ? META_DESC.superdeals[0]
        : `Shop ${dept.en} on Nook Market — a marketplace for Bangladesh. Prices are shown in taka (BDT).`;
    const descBn =
      deptSlug === "deals"
        ? META_DESC.superdeals[1]
        : `Nook Market-এ ${dept.bn} কিনুন — বাংলাদেশের একটি মার্কেটপ্লেস। দাম টাকায় (BDT) দেখানো হয়।`;
    out = setTitleAndDesc(
      out,
      bn ? titleBn : titleEn,
      bn ? descBn : descEn,
    );
    // SSR basics (P1 #27): a department landing's initial H1 was
    // the generic hero ("Big Sale, daily deals"), not the
    // department. Stamp the department name server-side; the
    // client catalogue heading renders the same name.
    if (!deptEmpty) {
      out = out.replace(
        /<h1 class="sale-hero-headline" id="page-title">[\s\S]*?<\/h1>/,
        () =>
          `<h1 class="sale-hero-headline" id="page-title"><span>${escapeAttr(bn ? dept.bn : dept.en)}</span></h1>`,
      );
    }
    if (patched) {
      // Rendered parity: the head script recomputes canonical
      // from lang alone and swaps generic BN meta in for stored-
      // BN readers. Patch both for THIS department (the canon
      // condition re-checks the live query, so SPA navigation to
      // another department/home is not pinned to this slug; the
      // BN literals only fire in the script's BN branch).
      const canonPatch = `var deptParam = new URLSearchParams(location.search).get("department");\n        var canon = deptParam && deptParam.trim() === ${jsStringLiteral(deptSlug)} ? "/?department=" + ${jsStringLiteral(canonSlug)} + (canonLang === "bn" ? "&lang=bn" : "") : (canonLang ? "/?lang=" + canonLang : "/");`;
      const bnDescPatch = `var bnDesc = ${jsStringLiteral(descBn)};`;
      const titleBnPatch = jsStringLiteral(titleBn);
      out = out
        .replace(
          'var canon = canonLang ? "/?lang=" + canonLang : "/";',
          () => canonPatch,
        )
        .replace(
          'var bnDesc = "নুক মার্কেটের ক্যাটালগ ও প্রতিদিনের অফার দেখুন।";',
          () => bnDescPatch,
        )
        .replace(
          '"বড় ছাড় — প্রতিদিনের অফার · নুক মার্কেট"',
          () => titleBnPatch,
        );
      const deptBase = `/?department=${encodeURIComponent(canonSlug)}`;
      out = setCanonicalAndAlternates(
        out,
        origin + deptBase + (bn ? "&lang=bn" : ""),
        // Empty department / bogus sub: self-canonical but
        // noindex (below), hreflang dropped until stocked /
        // cleaned — alternates must not advertise a noindex URL.
        deptEmpty || subBad || searchPageNoindex
          ? null
          : {
              en: `${origin}${deptBase}&lang=en`,
              bn: `${origin}${deptBase}&lang=bn`,
              "x-default": origin + deptBase,
            },
      );
      // CollectionPage structured data, alongside the shell's
      // Organization/WebSite graph (same truthful-fields rule).
      const ld = jsonForInlineScript({
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: bn ? dept.bn : dept.en,
        url: origin + deptBase + (bn ? "&lang=bn" : ""),
        inLanguage: bn ? "bn" : "en",
        isPartOf: { "@id": `${origin}/#website` },
      });
      out = out.replace("</head>", () =>
        `    <script type="application/ld+json">${ld}</script>\n  </head>`,
      );
    }
  } else if (bn) {
    // Exact strings the home head script swaps in for BN.
    // Loop 31 (E5-31-3): <title> swaps too, not only og:title.
    out = setTitleAndDesc(
      out,
      "বড় ছাড় — প্রতিদিনের অফার · নুক মার্কেট",
      "নুক মার্কেটের ক্যাটালগ ও প্রতিদিনের অফার দেখুন।",
    );
  }
  if (patched && !dept) {
    // Search query views canonicalise home, as the static
    // canonical="/" already declared. Loop 30 round2, mirroring
    // FE-1 (E5-30-3): EN is the default/x-default, so an explicit
    // ?lang=en canonicalises to the bare "/" (og:url mirrors
    // canonical via setCanonicalAndAlternates) — only BN keeps
    // ?lang=bn. hreflang en still points at /?lang=en so that
    // alternate really renders EN (persist + strip client-side).
    // Loop 31: an unknown department drops hreflang as well.
    out = setCanonicalAndAlternates(
      out,
      bn ? `${origin}/?lang=bn` : `${origin}/`,
      deptBad || subBad || searchPageNoindex
        ? null
        : {
            en: `${origin}/?lang=en`,
            bn: `${origin}/?lang=bn`,
            "x-default": `${origin}/`,
          },
    );
  }
  if (patched) {
    out = injectSharedMeta(out, origin, bn);
  } else if (bn) {
    out = out.replace('<html lang="en">', '<html lang="bn">');
  }
  if (deptBad || deptEmpty || subBad || searchPageNoindex) {
    out = setRobotsNoindex(out);
  }
  // Loop 32 round2 rendered half: market.js overwrites the
  // static/pre-paint title+H1 after render — alias groups via
  // departmentLabel(name, -1) (BN falls back to the EN name)
  // and a bogus sub via catalogueTitleText (raw sub). Neither
  // file is owned here, so pin the exact-match swap the same
  // way syncMeta verdicts are patched above: only the known
  // wrong strings are replaced, SPA navigation to any other
  // title/H1 is untouched, and navigating back re-fixes.
  // Fold into market.js (departmentLabel label() fallback +
  // bogus-sub title) at the next shell touch, then delete.
  const aliasBnFix =
    dept && META_ALIAS_DEPARTMENTS[deptSlug] && deptSlug !== "deals";
  if (aliasBnFix || subBad) {
    const fix = {
      // [from, toEn, toBn] exact title/H1 swaps; toBn null =
      // only swap when the page renders BN.
      titles: [],
      headings: [],
    };
    if (aliasBnFix) {
      fix.titles.push([`${dept.en} · নুক মার্কেট`, null, `${dept.bn} · নুক মার্কেট`]);
      fix.headings.push([dept.en, null, dept.bn]);
    }
    if (subBad) {
      const nameEn = dept ? dept.en : null;
      const nameBn = dept ? dept.bn : null;
      const titleEn = dept
        ? `${dept.en} · Nook Market`
        : "Nook Market — Daily deals and everyday finds";
      const titleBn = dept
        ? `${dept.bn} · নুক মার্কেট`
        : "বড় ছাড় — প্রতিদিনের অফার · নুক মার্কেট";
      fix.titles.push([`${subRaw} · Nook Market`, titleEn, titleBn]);
      fix.titles.push([`${subRaw} · নুক মার্কেট`, titleEn, titleBn]);
      if (nameEn) fix.headings.push([subRaw, nameEn, nameBn]);
    }
    const script =
      `<script>(function(){try{var fix=${jsonForInlineScript(fix)};` +
      `var apply=function(){var bn=document.documentElement.lang==="bn";` +
      `fix.titles.forEach(function(r){var to=bn?r[2]:r[1];if(to&&document.title===r[0])document.title=to;});` +
      `fix.headings.forEach(function(r){var to=bn?r[2]:r[1];if(!to)return;` +
      `["#page-title span","#catalogue-title"].forEach(function(sel){var el=document.querySelector(sel);` +
      `if(el&&el.textContent.trim()===r[0])el.textContent=to;});});};` +
      `apply();document.addEventListener("DOMContentLoaded",apply);` +
      `if(window.MutationObserver){var t=document.querySelector("title");` +
      `if(t)new MutationObserver(apply).observe(t,{childList:true});` +
      `var h=document.getElementById("page-title");` +
      `if(h)new MutationObserver(apply).observe(h,{childList:true,subtree:true,characterData:true});}` +
      `}catch(e){}})();</script>`;
    out = out.replace("</head>", () => `    ${script}\n  </head>`);
  }
  if (deptSlug === "tech" && dept) {
    // Loop 38 (S4) rendered pin (see techIdentityPinScript).
    const script = techIdentityPinScript(
      `(new URLSearchParams(location.search).get("department")||"").trim()==="tech"`,
    );
    out = out.replace("</head>", () => `    ${script}\n  </head>`);
  }
  return out;
}
// Council Loop 31 (E5-31-5): legal + /w/ shells carried absolute
// EN static meta and swapped BN in with pre-paint JS only, so a
// non-JS crawler/scraper got the English head (and the public
// origin even on loopback) for every ?lang=bn URL. The BN
// title/description already exist in each shell's own head
// script (legal: bnDesc + og:title literal; /w/: wMeta.bn) —
// extract and inject them server-side, self-canonical with
// lang, hreflang/og/JSON-LD on the serving origin. The head
// script re-runs the identical swap for stored-BN readers, and
// its canonLang line is patched so explicit ?lang=en no longer
// re-mints a ?lang=en canonical over the bare EN canonical
// (E5-31-4, rendered half).
const META_SHELL_PAGES = new Set([
  "/privacy.html",
  "/terms.html",
  "/seller-terms.html",
  "/shipping.html",
  "/accessibility.html",
]);
async function injectShellMeta(html, servedPath, request, url) {
  const origin = siteOrigin(request);
  const langParam = url.searchParams.get("lang");
  const bn = langParam === "bn";
  // Council Loop 34 (E5 P2): the 5 legal bodies are English
  // even at ?lang=bn (only title/meta/UI chrome localise), so
  // a bn hreflang alternate + ?lang=bn canonical promise a
  // Bangla legal page that does not exist. Legal pages now
  // canonicalise to the bare EN URL in both languages and
  // advertise en + x-default only; the BN title/description
  // and BN UI stay (they are real). /w/ wholesale shells are
  // genuinely bilingual and keep bn canonical + alternate.
  // Restore the bn alternate when the legal bodies are
  // actually translated.
  const isLegal = META_SHELL_PAGES.has(servedPath);
  let out = html.replace(
    'var canonLang = langParam === "en" || langParam === "bn" ? langParam : (isBn ? "bn" : null);',
    'var canonLang = langParam === "bn" || (langParam !== "en" && isBn) ? "bn" : null;',
  );
  if (isLegal) {
    // Rendered half: the head script would re-mint a
    // ?lang=bn canonical (explicit or stored BN) and
    // absolutize the bn alternate back in. Pin the canonical
    // to the bare EN path and drop the bn alternate there too.
    out = out
      .replace(
        /var canon = "\/[\w-]+\.html\?lang=" \+ canonLang;/,
        () => `var canon = ${jsStringLiteral(servedPath)};`,
      )
      .replace(
        "document.querySelectorAll('link[rel=\"canonical\"], link[rel=\"alternate\"][hreflang]').forEach(function (l) {",
        () =>
          "document.querySelectorAll('link[rel=\"canonical\"], link[rel=\"alternate\"][hreflang]').forEach(function (l) {\n          if (l.getAttribute(\"hreflang\") === \"bn\") { l.remove(); return; }",
      );
  }
  if (bn) {
    let bnTitle = null;
    let bnDesc = null;
    const wMeta = out.match(
      /bn:\s*\{\s*title:\s*"((?:[^"\\]|\\.)*)",\s*ogTitle:\s*"((?:[^"\\]|\\.)*)",\s*desc:\s*"((?:[^"\\]|\\.)*)"/,
    );
    if (wMeta) {
      bnTitle = jsString(wMeta[1]);
      bnDesc = jsString(wMeta[3]);
    } else {
      const descMatch = out.match(/var bnDesc = "((?:[^"\\]|\\.)*)";/);
      const titleMatch = out.match(
        /querySelector\('meta\[property="og:title"\]'\)\.setAttribute\("content", "((?:[^"\\]|\\.)*)"\)/,
      );
      if (descMatch) bnDesc = jsString(descMatch[1]);
      if (titleMatch) bnTitle = jsString(titleMatch[1]);
    }
    // Scan 2026-12-18 P1 #26: the shipped legal//w/ shells
    // contain NO bnDesc/wMeta literals to extract (verified:
    // zero matches in all 30 files), so ?lang=bn served the
    // English title/description. Fall back to real BN copy:
    // legal titles are the store-language.js dictionary strings
    // for these exact EN titles; /w/ titles derive from the
    // department BN name in the same meta data the page uses.
    if (!bnTitle || !bnDesc) {
      const LEGAL_BN = {
        "/privacy.html": [
          "গোপনীয়তা নীতি — Nook Market",
          "Nook Market গোপনীয়তা নীতি — Nook কোন তথ্য সংরক্ষণ করে, কী কখনো বিক্রি করে না এবং কীভাবে আপনার তথ্য মুছবেন।",
        ],
        "/terms.html": [
          "ব্যবহারের শর্তাবলি — Nook Market",
          "Nook Market ব্যবহারের শর্তাবলি — বাংলাদেশের এই মার্কেটপ্লেস ব্যবহারের নিয়ম ও শর্ত।",
        ],
        "/seller-terms.html": [
          "বিক্রেতার শর্তাবলি — Nook Market",
          "Nook Market বিক্রেতার শর্তাবলি — Nook Market-এ বিক্রি করার নিয়ম, ফি ও দায়িত্ব।",
        ],
        "/shipping.html": [
          "ডেলিভারি নীতি — Nook Market",
          "Nook Market ডেলিভারি নীতি — বাংলাদেশে ডেলিভারির সময়, চার্জ ও ক্যাশ অন ডেলিভারি।",
        ],
        "/accessibility.html": [
          "অ্যাক্সেসিবিলিটি — Nook Market",
          "Nook Market অ্যাক্সেসিবিলিটি — সবার জন্য Nook Market ব্যবহারযোগ্য করার আমাদের প্রতিশ্রুতি।",
        ],
      };
      if (LEGAL_BN[servedPath]) {
        bnTitle = bnTitle ?? LEGAL_BN[servedPath][0];
        bnDesc = bnDesc ?? LEGAL_BN[servedPath][1];
      } else {
        const slug = servedPath.match(/^\/w\/wholesale-([\w-]+)\.html$/)?.[1];
        const dept = slug
          ? (await loadMetaData()).departments.get(slug)
          : null;
        if (dept) {
          bnTitle = bnTitle ?? `${dept.bn} পাইকারি · নুক মার্কেট`;
          bnDesc =
            bnDesc ??
            `${dept.bn} পাইকারি Nook Market-এ — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা। দাম টাকায় (BDT) দেখানো হয়।`;
        }
      }
    }
    out = setTitleAndDesc(out, bnTitle, bnDesc);
  } else {
    // EN: shells ship <title> + description but no og:* — mirror
    // them into og:title/og:description (inserted by
    // setTitleAndDesc/setHeadTag when absent, P1 #25).
    const enTitle = out.match(/<title>([^<]*)<\/title>/)?.[1] ?? null;
    const enDesc =
      out.match(/<meta[^>]*name="description"[^>]*content="([^"]*)"/)?.[1] ??
      out.match(/<meta[^>]*content="([^"]*)"[^>]*name="description"/)?.[1] ??
      null;
    const decode = (value) =>
      value
        ?.replaceAll("&amp;", "&")
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'");
    out = setTitleAndDesc(out, decode(enTitle), decode(enDesc));
  }
  // Loop 32 round2: /w/wholesale-<dept>.html for an empty
  // department gets the same verdict as the department landing
  // — usable, self-canonical, noindex, hreflang dropped, and
  // removed from the sitemap (sendSitemap) until stocked.
  const wholesaleSlug = servedPath.match(
    /^\/w\/wholesale-([\w-]+)\.html$/,
  )?.[1];
  const shellEmpty = wholesaleSlug
    ? deptIsEmpty(await loadDeptCatalog(), wholesaleSlug) === true
    : false;
  // Council Loop 38 (S5, E5 P3): legal + /w/ shells ignored
  // filter params — terms.html?q=x, wholesale-phones.html?q=x
  // shipped indexable + hreflang as duplicates of the clean
  // shell. Same rule as home/commerce (Loop 37 S2): any
  // non-empty FILTER_NOINDEX_PARAMS value -> noindex, hreflang
  // dropped, canonical still the clean shell URL. Empty values
  // and utm_* stay indexable. Rendered half needs no pin: the
  // shell head scripts only absolutize canonical/alternates
  // that exist and never touch robots, so the static verdict
  // is the rendered verdict (verified Playwright EN/BN).
  const filterNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  // Council Loop 38 (S4): /w/wholesale-tech.html shipped the
  // taxonomy "Electronics Wholesale" identity. Patch the
  // shell's own wMeta literals (its syncWMeta re-runs them
  // rendered) + the static title/desc to the Tech identity.
  if (servedPath === "/w/wholesale-tech.html") {
    out = out
      .replaceAll("Electronics Wholesale", "Tech Wholesale")
      .replaceAll("ইলেকট্রনিকস পাইকারি", "টেক পাইকারি");
    out = setTitleAndDesc(
      out,
      bn ? "টেক পাইকারি · নুক মার্কেট" : "Tech Wholesale · Nook Market",
      bn
        ? "টেক পাইকারি Nook Market-এ — বাংলাদেশের জন্য ভলিউম দাম ও সরবরাহকারীদের তালিকা। দাম টাকায় (BDT) দেখানো হয়।"
        : "Tech Wholesale on Nook Market — volume pricing and supplier listings for Bangladesh. Prices are shown in taka (BDT).",
    );
    // Rendered H1 still reads the taxonomy name from the
    // shell body (verified Playwright) — same guarded pin.
    const script = techIdentityPinScript(
      `location.pathname==="/w/wholesale-tech.html"`,
    );
    out = out.replace("</head>", () => `    ${script}\n  </head>`);
  }
  out = setCanonicalAndAlternates(
    out,
    // Loop 34: legal canonical is the bare EN URL even for
    // ?lang=bn (English body); /w/ keeps its BN canonical.
    origin + servedPath + (bn && !isLegal ? "?lang=bn" : ""),
    shellEmpty || filterNoindex
      ? null
      : isLegal
        ? {
            en: `${origin}${servedPath}?lang=en`,
            "x-default": origin + servedPath,
          }
        : {
            en: `${origin}${servedPath}?lang=en`,
            bn: `${origin}${servedPath}?lang=bn`,
            "x-default": origin + servedPath,
          },
  );
  if (shellEmpty || filterNoindex) out = setRobotsNoindex(out);
  out = injectSharedMeta(out, origin, bn);
  // Council Loop 39 FE-4 (E5 schema opportunity): BreadcrumbList
  // mirroring the visible crumb — legal pages render
  // Home / <page>, /w/ shells render Home > Wholesale > <aeLabel>
  // (wholesaleCategoryPage). No schema on noindex shells.
  if (!shellEmpty && !filterNoindex) {
    const langPath = (path) =>
      origin + path + (bn && !isLegal ? (path.includes("?") ? "&" : "?") + "lang=bn" : "");
    let crumbs = null;
    if (isLegal) {
      const title = out.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
      const name = title.replace(/\s*[—·-]\s*(?:Nook Market|নুক মার্কেট)$/, "").trim();
      if (name) {
        crumbs = [
          [bn ? "হোম" : "Home", origin + "/"],
          [name, origin + servedPath],
        ];
      }
    } else if (wholesaleSlug) {
      const meta = await loadMetaData();
      const dept = meta.departments.get(wholesaleSlug);
      const aeLabel = meta.aeLabels.get(wholesaleSlug) ?? dept?.en;
      if (aeLabel) {
        crumbs = [
          [bn ? "হোম" : "Home", langPath("/")],
          [bn ? "পাইকারি" : "Wholesale", langPath("/commerce.html?view=wholesale")],
          [
            bn ? (meta.labels.get(aeLabel) ?? dept?.bn ?? aeLabel) : aeLabel,
            origin + servedPath + (bn ? "?lang=bn" : ""),
          ],
        ];
      }
    }
    out = injectLd(out, [breadcrumbLd(crumbs)]);
  }
  return out;
}
// Council Loop 33 (E5-33-4 + E5-33-2): the 404 shell shipped
// EN-only static head/body and no manifest link — ?lang=bn
// still served lang="en" + EN title/desc to non-JS clients
// (the shell's own scripts localize only with JS + storage).
// Inject the shell's exact BN strings (its bnLabels / head-
// script description / BN title, copied verbatim) when
// ?lang=bn is explicit, plus the manifest link every other
// page carries. No canonical/og/hreflang is added — a 404
// stays noindex and unshareable by design. Stored-BN readers
// without the param remain the shell script's job, as before.
function injectNotFoundMeta(html, url) {
  let out = html;
  if (!/rel="manifest"/.test(out)) {
    out = out.replace(
      "</head>",
      () => '  <link rel="manifest" href="/manifest.webmanifest" />\n</head>',
    );
  }
  if (url?.searchParams.get("lang") === "bn") {
    out = setTitleAndDesc(
      out,
      "পৃষ্ঠা পাওয়া যায়নি · Nook Market",
      "এই পাতাটি Nook Market-এ নেই। এটি সরানো হয়ে থাকতে পারে, অথবা লিঙ্কটি ভুল টাইপ করা হয়ে থাকতে পারে।",
    );
    out = out
      .replace('<html lang="en">', '<html lang="bn">')
      .replace(
        '<p class="code">404</p>',
        () => '<p class="code">৪০৪</p>',
      )
      .replace(
        '<span data-i18n="Page not found">Page not found</span>',
        () =>
          '<span data-i18n="Page not found">পৃষ্ঠা পাওয়া যায়নি</span>',
      )
      .replace(
        "This page doesn&rsquo;t exist on Nook Market. It may have moved, or the link may be mistyped.",
        () =>
          "এই পাতাটি Nook Market-এ নেই। এটি সরানো হয়ে থাকতে পারে, অথবা লিঙ্কটি ভুল টাইপ করা হয়ে থাকতে পারে।",
      )
      .replace(
        '<span data-i18n="Back to Nook Market">Back to Nook Market</span>',
        () =>
          '<span data-i18n="Back to Nook Market">Nook Market-এ ফিরে যান</span>',
      );
  }
  return out;
}

// Affiliate SEO (2026-12-15): affiliate terms + personal shop
// pages shipped generic/no meta, so scrapers and Google saw no
// canonical, no share image and (for shops) no per-shop title.
// Server-inject the same verdict the client renders, mirroring
// injectShellMeta: terms is a legal-style EN page (bare EN
// canonical, en + x-default), a shop is indexable only once the
// backend proves it exists and is published (fail-closed
// noindex otherwise, like product/store entities). Dashboard
// (/affiliate.html) and admin keep their static noindex.
const affiliateShopCache = new Map();
async function loadAffiliateShop(slug) {
  const cached = affiliateShopCache.get(slug);
  if (cached && cached.expires > Date.now()) return cached.data;
  let data = null;
  try {
    const response = await fetch(
      `${backendUrl}/api/v1/public/affiliate-shop/${encodeURIComponent(slug)}`,
      { signal: AbortSignal.timeout(1200), headers: { Accept: "application/json" } },
    );
    if (response.status === 200) {
      const body = await response.json();
      if (body?.data?.slug) data = body.data;
    }
  } catch {
    data = null;
  }
  if (affiliateShopCache.size >= 500) affiliateShopCache.clear();
  affiliateShopCache.set(slug, {
    expires: Date.now() + (data ? 60_000 : 300_000),
    data,
  });
  return data;
}
function absolutizeImage(value, origin) {
  const raw = String(value ?? "").trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("//")) return `${origin}/icons/og-image.png`;
  if (raw.startsWith("/")) return origin + raw;
  return `${origin}/icons/og-image.png`;
}
async function injectAffiliateShopMeta(html, request, url) {
  const origin = siteOrigin(request);
  const slug = url.pathname.match(/^\/shop\/([A-Za-z0-9-]{3,80})$/)?.[1];
  const canonical = slug ? `${origin}/shop/${slug}` : `${origin}/shop.html`;
  const filterNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  const shop = slug ? await loadAffiliateShop(slug) : null;
  let out = html;
  if (shop) {
    const title = `${String(shop.title || "Affiliate Shop").trim()} — Nook`;
    const desc =
      String(shop.bio || "").trim().slice(0, 300) ||
      `${String(shop.title || "This affiliate").trim()} shop on Nook Market — hand-picked products for buyers in Bangladesh. Prices are shown in taka (BDT).`;
    out = setTitleAndDesc(out, title, desc);
    const image = absolutizeImage(shop.cover_url, origin);
    out = setHeadTag(
      out,
      /<meta[^>]*property="og:image"[^>]*>/,
      metaTag("property", "og:image", image),
    );
    out = setHeadTag(
      out,
      /<meta[^>]*name="twitter:image"[^>]*>/,
      metaTag("name", "twitter:image", image),
    );
    if (!filterNoindex) {
      const products = Array.isArray(shop.products) ? shop.products.slice(0, 50) : [];
      out = injectLd(out, [
        {
          "@context": "https://schema.org",
          "@type": "CollectionPage",
          name: title,
          description: desc,
          url: canonical,
          isPartOf: { "@type": "WebSite", name: "Nook Market", url: `${origin}/` },
          mainEntity: {
            "@type": "ItemList",
            itemListElement: products.map((product, index) => ({
              "@type": "ListItem",
              position: index + 1,
              item: {
                "@type": "Product",
                name: String(product.name ?? ""),
                url: origin + productPath(product.name, product.id ?? ""),
                ...(product.image_path
                  ? { image: absolutizeImage(product.image_path, origin) }
                  : {}),
                offers: {
                  "@type": "Offer",
                  priceCurrency: "BDT",
                  price: Number(product.price) || 0,
                  availability:
                    Number(product.stock) > 0
                      ? "https://schema.org/InStock"
                      : "https://schema.org/OutOfStock",
                },
              },
            })),
          },
        },
        breadcrumbLd([
          ["Home", `${origin}/`],
          ["Affiliate programme", `${origin}/commerce.html?view=affiliate`],
          [String(shop.title || "Affiliate Shop").trim(), canonical],
        ]),
      ]);
    }
  }
  out = setCanonicalAndAlternates(out, canonical, null);
  if (!shop || filterNoindex || !Array.isArray(shop.products) || shop.products.length === 0) out = setRobotsNoindex(out);
  out = injectSharedMeta(out, origin, false);
  // injectSharedMeta rewrites og:image to the brand card; a real
  // shop cover must win back for share previews.
  if (shop?.cover_url) {
    const image = absolutizeImage(shop.cover_url, origin);
    out = setHeadTag(
      out,
      /<meta[^>]*property="og:image"[^>]*>/,
      metaTag("property", "og:image", image),
    );
    out = setHeadTag(
      out,
      /<meta[^>]*name="twitter:image"[^>]*>/,
      metaTag("name", "twitter:image", image),
    );
    out = out.replace(/\s*<meta property="og:image:(?:width|height|type)"[^>]*>/g, "");
  }
  return out;
}
function injectAffiliateTermsMeta(html, request, url) {
  const origin = siteOrigin(request);
  const filterNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  let out = setCanonicalAndAlternates(
    html,
    `${origin}/affiliate-terms.html`,
    filterNoindex
      ? null
      : {
          en: `${origin}/affiliate-terms.html`,
          "x-default": `${origin}/affiliate-terms.html`,
        },
  );
  if (filterNoindex) out = setRobotsNoindex(out);
  out = injectSharedMeta(out, origin, false);
  if (!filterNoindex) {
    out = injectLd(out, [
      breadcrumbLd([
        ["Home", `${origin}/`],
        ["Affiliate programme", `${origin}/commerce.html?view=affiliate`],
        ["Affiliate Terms and Rules", `${origin}/affiliate-terms.html`],
      ]),
    ]);
  }
  return out;
}
// Public affiliate leaderboard (2026-12-16): /affiliate-leaderboard
// is the canonical, indexable URL (the router rewrites it to
// affiliate-leaderboard.html; the .html spelling 301s back).
// Static head in the file is the EN fallback; here canonical/OG/
// hreflang are absolutized against the resolved origin, ?lang=bn
// gets the BN title/description, and period/lang variants
// canonicalise to the bare URL (en/x-default) / ?lang=bn (bn),
// mirroring the commerce lang rule. Filter params noindex it,
// same rule as every other landing.
function injectLeaderboardMeta(html, request, url) {
  const origin = siteOrigin(request);
  const bn = url.searchParams.get("lang") === "bn";
  const filterNoindex = FILTER_NOINDEX_PARAMS.some(
    (key) => (url.searchParams.get(key) || "").trim() !== "",
  );
  let out = html;
  if (bn) {
    out = setTitleAndDesc(
      out,
      "অ্যাফিলিয়েট লিডারবোর্ড · Nook Market",
      "Nook Market অ্যাফিলিয়েট লিডারবোর্ড — বাংলাদেশে সবচেয়ে সক্রিয় Nook অ্যাফিলিয়েটদের সাপ্তাহিক ও মাসিক র‍্যাংকিং। নাম গোপনীয়তার জন্য আংশিক লুকানো।",
    );
  }
  out = setCanonicalAndAlternates(
    out,
    `${origin}/affiliate-leaderboard${bn ? "?lang=bn" : ""}`,
    filterNoindex
      ? null
      : {
          en: `${origin}/affiliate-leaderboard?lang=en`,
          bn: `${origin}/affiliate-leaderboard?lang=bn`,
          "x-default": `${origin}/affiliate-leaderboard`,
        },
  );
  if (filterNoindex) out = setRobotsNoindex(out);
  out = injectSharedMeta(out, origin, bn);
  if (!filterNoindex) {
    out = injectLd(out, [
      breadcrumbLd([
        [bn ? "হোম" : "Home", `${origin}/${bn ? "?lang=bn" : ""}`],
        [
          bn ? "অ্যাফিলিয়েট প্রোগ্রাম" : "Affiliate programme",
          `${origin}/commerce.html?view=affiliate${bn ? "&lang=bn" : ""}`,
        ],
        [
          bn ? "অ্যাফিলিয়েট লিডারবোর্ড" : "Affiliate Leaderboard",
          `${origin}/affiliate-leaderboard${bn ? "?lang=bn" : ""}`,
        ],
      ]),
    ]);
  }
  return out;
}
// Returns the rewritten HTML, or null when this page gets no
// injection.
async function injectPageMeta(html, servedPath, request, url) {
  if (servedPath === "/" || servedPath === "/index.html") {
    return injectHomeMeta(html, request, url);
  }
  if (servedPath === "/commerce.html") {
    return injectCommerceMeta(html, request, url);
  }
  if (
    META_SHELL_PAGES.has(servedPath) ||
    /^\/w\/[\w-]+\.html$/.test(servedPath)
  ) {
    return injectShellMeta(html, servedPath, request, url);
  }
  // Direct /404.html (200 + noindex, known shape) gets the
  // same BN/manifest injection as a true 404 (sendNotFound).
  if (servedPath === "/affiliate-terms.html") {
    return injectAffiliateTermsMeta(html, request, url);
  }
  if (servedPath === "/shop.html") {
    return injectAffiliateShopMeta(html, request, url);
  }
  if (servedPath === "/affiliate-leaderboard.html") {
    return injectLeaderboardMeta(html, request, url);
  }
  if (servedPath === "/404.html") {
    return injectNotFoundMeta(html, url);
  }
  return null;
}

// Council Loop 34 (E5 P2): product + store URLs for the
// sitemap, read from the backend catalogue (products paginate
// at 100/page — 725 today; stores likewise). Cached 5 min on
// success, 15 s on error, last-good kept on error (same
// pattern as loadDeptCatalog); a cold backend failure yields
// null and the sitemap simply omits catalogue URLs rather
// than failing or advertising unverified ids. Only stores
// with products are listed — empty/test storefronts are the
// store equivalent of an empty department.
let sitemapCatalogCache = { expires: 0, data: null };
// Loop 35 (E7 P2): single-flight — concurrent cold/expired
// sitemap hits share one catalogue load instead of each
// stampeding the backend (and its shared 127.0.0.1 read bucket).
let sitemapCatalogInflight = null;
function loadSitemapCatalog() {
  if (sitemapCatalogCache.expires > Date.now()) {
    return Promise.resolve(sitemapCatalogCache.data);
  }
  if (!sitemapCatalogInflight) {
    sitemapCatalogInflight = loadSitemapCatalogUncached().finally(() => {
      sitemapCatalogInflight = null;
    });
  }
  return sitemapCatalogInflight;
}
async function loadSitemapCatalogUncached() {
  const fetchPage = async (kind, page) => {
    const response = await fetch(
      `${backendUrl}/api/v1/${kind}?page=${page}&per_page=100`,
      { signal: AbortSignal.timeout(3000), headers: { Accept: "application/json" } },
    );
    if (response.status !== 200) throw new Error(`${kind} status`);
    const body = await response.json();
    if (!Array.isArray(body?.items)) throw new Error(`${kind} shape`);
    return body;
  };
  // Loop 35 (E7 P2): pages fetched SEQUENTIALLY (was Promise.all
  // over every page — up to ~400 concurrent backend GETs at the
  // 200-page cap). One in-flight backend request at a time; the
  // 5 min cache + single-flight above amortise the cold cost.
  const fetchAll = async (kind) => {
    const first = await fetchPage(kind, 1);
    const pages = Math.min(Number(first.total_pages) || 1, 200);
    const bodies = [first];
    for (let page = 2; page <= pages; page += 1) {
      bodies.push(await fetchPage(kind, page));
    }
    return bodies.flatMap((body) => body.items);
  };
  try {
    const products = await fetchAll("products");
    const stores = await fetchAll("stores");
    // Affiliate SEO (2026-12-15): published affiliate shops join
    // the sitemap. A failure here (older backend without the
    // endpoint) must not drop product/store URLs.
    let affiliateShops = [];
    try {
      const shopResponse = await fetch(
        `${backendUrl}/api/v1/public/affiliate-shops`,
        { signal: AbortSignal.timeout(3000), headers: { Accept: "application/json" } },
      );
      if (shopResponse.status === 200) {
        const shopBody = await shopResponse.json();
        const rows = shopBody?.data?.shops;
        if (Array.isArray(rows)) {
          affiliateShops = rows
            .filter((row) => row?.slug && /^[A-Za-z0-9-]{3,80}$/.test(String(row.slug)))
            .map((row) => ({
              slug: String(row.slug),
              lastmod:
                typeof row.updated_at === "string" &&
                /^\d{4}-\d{2}-\d{2}/.test(row.updated_at)
                  ? row.updated_at.slice(0, 10)
                  : null,
            }));
        }
      }
    } catch {
      affiliateShops = [];
    }
    if (!products.length) throw new Error("products empty");
    const data = {
      products: products
        .filter(
          (row) =>
            row?.id &&
            /^[\w-]+$/.test(String(row.id)) &&
            // Batch A #7: [DEMO] / demo-store products never
            // enter the sitemap; real products still do.
            !isDemoProductName(row.name) &&
            !isDemoStoreIdentity(row.store_slug, row.store_name),
        )
        .map((row) => ({
          id: String(row.id),
          name: typeof row.name === "string" ? row.name : "",
          lastmod: (() => {
            const stamp =
              typeof row.updated_at === "string" &&
              /^\d{4}-\d{2}-\d{2}/.test(row.updated_at)
                ? row.updated_at
                : typeof row.created_at === "string" &&
                    /^\d{4}-\d{2}-\d{2}/.test(row.created_at)
                  ? row.created_at
                  : null;
            return stamp ? stamp.slice(0, 10) : null;
          })(),
        })),
      stores: stores
        .filter(
          (row) =>
            row?.slug &&
            /^[\w-]+$/.test(String(row.slug)) &&
            // Loop 35 (E5 P2) + Batch A #7: demo store (any
            // slug/name spelling) never in the sitemap.
            !isDemoStoreIdentity(row.slug, row.name) &&
            (Number(row.product_count) || 0) > 0,
        )
        .map((row) => ({
          slug: String(row.slug),
          lastmod: (() => {
            const stamp =
              typeof row.updated_at === "string" &&
              /^\d{4}-\d{2}-\d{2}/.test(row.updated_at)
                ? row.updated_at
                : typeof row.created_at === "string" &&
                    /^\d{4}-\d{2}-\d{2}/.test(row.created_at)
                  ? row.created_at
                  : null;
            return stamp ? stamp.slice(0, 10) : null;
          })(),
        })),
      affiliateShops,
    };
    sitemapCatalogCache = { expires: Date.now() + 300_000, data };
    return data;
  } catch {
    sitemapCatalogCache = {
      expires: Date.now() + 15_000,
      data: sitemapCatalogCache.data,
    };
    return sitemapCatalogCache.data;
  }
}
// Loop 35 (E7 P2): the built sitemap body is cached (60 s,
// keyed by origin + template mtime/size), gzipped once, and
// served with a body-hash ETag + Last-Modified = build time so
// If-None-Match / If-Modified-Since answer 304. Build is
// single-flight per key. Previously every hit rebuilt the full
// 168 KB XML, identity-only, validators ignored.
const sitemapBodyCache = new Map();
const sitemapBodyInflight = new Map();
async function buildSitemap(origin, info) {
  // Loop 20 W1 (P3): public/sitemap.xml is a template whose locs use
  // the local origin — serving it verbatim would advertise
  // http://localhost:3000 on the live site. Rewrite the origin to
  // the resolved site origin (Loop 27: allowlist/configured, never
  // the raw request headers — see siteOrigin above).
    const raw = await readFile(resolve(root, "sitemap.xml"), "utf8");
    // Council Loop 27 (E5 P3): no <lastmod> on any entry. This
    // sitemap is server-generated from the template, so stamp each
    // entry lacking one with the template's mtime date — the last
    // time the listed URL set actually changed — rather than
    // inventing per-page dates or claiming "today" on every fetch.
    const lastmod = info.mtime.toISOString().slice(0, 10);
    // Scan 2026-12-18 (SEO P3): every template entry carried the
    // sitemap template's own mtime as lastmod — stale/wrong for
    // pages edited since. Stamp each entry with the mtime of
    // the file that actually serves it (legal//w/ shell, home,
    // commerce shell); department landings use taxonomy.js,
    // the data that defines them. Unknown shapes keep the
    // template date rather than inventing one.
    const fileMtimeCache = new Map();
    const fileLastmod = async (rel) => {
      if (!fileMtimeCache.has(rel)) {
        try {
          const fileInfo = await stat(resolve(root, rel));
          fileMtimeCache.set(rel, fileInfo.mtime.toISOString().slice(0, 10));
        } catch {
          fileMtimeCache.set(rel, lastmod);
        }
      }
      return fileMtimeCache.get(rel);
    };
    const locLastmod = async (loc) => {
      const pathOnly = loc
        .replace(/^https?:\/\/[^/]+/, "")
        .split("?")[0];
      if (/[?&]department=/.test(loc)) {
        return fileLastmod("market-assets/taxonomy.js");
      }
      if (pathOnly === "/" || pathOnly === "") return fileLastmod("index.html");
      if (pathOnly === "/commerce.html") return fileLastmod("commerce.html");
      if (/^\/(?:w\/)?[\w-]+\.html$/.test(pathOnly)) {
        return fileLastmod(pathOnly.slice(1));
      }
      return lastmod;
    };
    let withLastmod = "";
    {
      const entries = raw.split(/(?=<url>)/);
      for (const chunk of entries) {
        const loc = chunk.match(/<loc>([^<]*)<\/loc>/)?.[1];
        if (!loc || chunk.includes("<lastmod>")) {
          withLastmod += chunk;
          continue;
        }
        const date = await locLastmod(loc);
        withLastmod += chunk.replace(
          "</loc>",
          `</loc><lastmod>${date}</lastmod>`,
        );
      }
    }
    // Council Loop 31 (E5-31-6): the template omits indexable
    // URLs the server now proves distinct — every help article,
    // seller-register, and department=motorcycles (a real
    // department the template predates). Generated here from
    // the same parsed data the meta injector uses, deduped
    // against the template, so the sitemap can never advertise
    // an article/department that does not exist.
    // Loop 32 round2: the nav alias landings + deals join the
    // sitemap (superdeals leaves it — it canonicalises to
    // deals), and empty departments (backend-proven 0, cached)
    // leave it, department and /w/ wholesale locs alike, until
    // stocked. Unknown stock keeps the loc (fail open).
    const { departments, articles } = await loadMetaData();
    const catalog = await loadDeptCatalog(3000);
    const sitemapCatalog = await loadSitemapCatalog();
    const stocked = (slug) => deptIsEmpty(catalog, slug) !== true;
    const pruned = withLastmod.replace(
      /\s*<url>[\s\S]*?<\/url>/g,
      (entry) => {
        const loc = entry.match(/<loc>([^<]*)<\/loc>/)?.[1] ?? "";
        const deptLoc = loc.match(/[?&]department=([\w-]+)/)?.[1];
        const wholesaleLoc = loc.match(
          /\/w\/wholesale-([\w-]+)\.html/,
        )?.[1];
        const slug = deptLoc ?? wholesaleLoc;
        if (slug && !stocked(slug)) return "";
        // Loop 37 (S7): department=tech is self-canonical
        // again (8 products vs the electronics group's 13), so
        // its template loc stays, guarded by stocked() above.
        // The demo store is noindex — never advertised, even
        // if the template lists it.
        if (/[?&](?:slug|id)=(?:demo-store|nook-demo-store)(?:&|&amp;|$)/.test(loc)) return "";
        // Batch A #7: a template /product/demo-… loc is a
        // [DEMO] product (slugified prefix) — never advertised.
        if (/\/product\/demo-/.test(loc)) return "";
        // Product name URLs (2026-12-16): a legacy
        // view=product&id= template loc leaves the sitemap —
        // the slug form is re-added from the catalogue below.
        // Only when the catalogue actually loaded, so a backend
        // outage never strips every product loc at once.
        if (sitemapCatalog && /view=product(?:&|&amp;)/.test(loc)) {
          return "";
        }
        // Store id-spelling duplicates the slug canonical
        // (re-added from the catalogue below).
        if (sitemapCatalog && /view=store(?:&|&amp;)id=/.test(loc)) {
          return "";
        }
        // Loop 34: noindex help articles leave the sitemap
        // even if a template edit ever lists one.
        const article = loc.match(/[?&]article=([\w-]+)/)?.[1];
        if (article && META_NOINDEX_HELP_ARTICLES.has(article)) return "";
        return entry;
      },
    );
    const extras = [];
    const extraSeen = new Set();
    const extra = (path, changefreq, priority, entryLastmod = lastmod) => {
      const loc = `http://localhost:3000${path.replaceAll("&", "&amp;")}`;
      if (raw.includes(`<loc>${loc}</loc>`) || extraSeen.has(loc)) return;
      extraSeen.add(loc);
      extras.push(
        `  <url><loc>${loc}</loc><lastmod>${entryLastmod}</lastmod><changefreq>${changefreq}</changefreq><priority>${priority}</priority></url>`,
      );
    };
    if (departments.has("motorcycles") && stocked("motorcycles")) {
      extra("/?department=motorcycles", "weekly", "0.6");
    }
    for (const slug of Object.keys(META_ALIAS_DEPARTMENTS)) {
      if (stocked(slug)) {
        extra(
          `/?department=${slug}`,
          slug === "deals" ? "daily" : "weekly",
          slug === "deals" ? "0.7" : "0.6",
        );
      }
    }
    // Council Loop 36 (E5 P3): the 10 stocked departments
    // with no /w/wholesale-<slug>.html shell self-canonicalise
    // to view=wholesale-cat&dept=<slug> (Loop 35) and are
    // indexable, but were absent from the sitemap (854 locs,
    // 0 wholesale-cat) — discovery depended on JS-rendered
    // internal links alone. Add exactly those 10 canonicals
    // (854→864), guarded the same way their canonical is: a
    // slug that gains a shell later canonicalises to /w/…
    // (already a template loc) and drops out of here, and an
    // emptied department leaves until restocked.
    const wholesaleShells = await loadWholesaleShells();
    for (const slug of [
      "girls",
      "boys",
      "computers",
      "lighting",
      "health",
      "garden",
      "security",
      "weddings",
      "food-service",
      "wholesale-packaging",
    ]) {
      if (
        departments.has(slug) &&
        stocked(slug) &&
        !wholesaleShells.has(slug)
      ) {
        extra(
          `/commerce.html?view=wholesale-cat&dept=${encodeURIComponent(slug)}`,
          "weekly",
          "0.6",
        );
      }
    }
    extra("/commerce.html?view=seller-register", "weekly", "0.6");
    // Affiliate SEO (2026-12-15): programme + terms are indexable
    // affiliate landings; dedupe in extra() keeps one loc each
    // even if the template already lists them. 2026-12-16: the
    // programme loc stays the canonical ?view=affiliate URL —
    // /affiliate-programme 301-redirects to it, so the easy URL
    // is never advertised here. The help-article loop below now
    // includes coupon-affiliate (removed from the noindex set).
    extra("/commerce.html?view=affiliate", "weekly", "0.7");
    extra("/affiliate-terms.html", "monthly", "0.5");
    extra("/affiliate-leaderboard", "weekly", "0.6");
    for (const id of articles.keys()) {
      // Loop 34: not-applicable / coupon-off articles are
      // noindex (injectCommerceMeta) — never advertise them.
      if (META_NOINDEX_HELP_ARTICLES.has(id)) continue;
      extra(
        `/commerce.html?view=help&article=${encodeURIComponent(id)}`,
        "monthly",
        "0.5",
      );
    }
    // Loop 34 (E5 P2): the catalogue itself — every product
    // (canonical /product/<slug>-<id> since 2026-12-16; slug
    // from the catalogue name, "product" fallback) and every
    // stocked store (canonical view=store&slug=), backend-
    // cached above (loaded before pruning, see there).
    if (sitemapCatalog) {
      for (const product of sitemapCatalog.products) {
        extra(
          productPath(product.name, product.id),
          "weekly",
          "0.6",
          product.lastmod ?? lastmod,
        );
      }
      for (const shop of sitemapCatalog.affiliateShops ?? []) {
        extra(
          `/shop/${encodeURIComponent(shop.slug)}`,
          "weekly",
          "0.6",
          shop.lastmod ?? lastmod,
        );
      }
      for (const store of sitemapCatalog.stores) {
        extra(
          `/commerce.html?view=store&slug=${encodeURIComponent(store.slug)}`,
          "weekly",
          "0.6",
          store.lastmod ?? lastmod,
        );
      }
    }
    const merged = extras.length
      ? pruned.replace("</urlset>", () => `${extras.join("\n")}\n</urlset>`)
      : pruned;
    // Dedupe by <loc> (template + generated overlap): first wins.
    const seenLocs = new Set();
    const completed = merged.replace(
      /\s*<url>[\s\S]*?<\/url>/g,
      (entry) => {
        const loc = entry.match(/<loc>([^<]*)<\/loc>/)?.[1] ?? "";
        if (!loc || seenLocs.has(loc)) return loc ? "" : entry;
        seenLocs.add(loc);
        return entry;
      },
    );
    return Buffer.from(completed.replaceAll("http://localhost:3000", origin));
}
function sendSitemapEntry(request, response, entry) {
  // Range slices the identity body (same verdict as the static
  // path); gzip applies to full-body responses only.
  const rangePresent = Boolean(request.headers.range);
  const gzipped =
    !rangePresent &&
    entry.body.length >= GZIP_MIN_BYTES &&
    acceptsGzip(request);
  const etag = variantEtag(entry.etag, gzipped);
  const headers = {
    ...baseHeaders,
    "Content-Type": "application/xml; charset=utf-8",
    "Content-Security-Policy": STATIC_CSP,
    "Cache-Control": "no-cache",
    // Loop 30: body varies by Host; Loop 35 adds Accept-Encoding.
    Vary: "Host, Accept-Encoding",
    ETag: etag,
    "Last-Modified": new Date(entry.lastModifiedMs).toUTCString(),
  };
  const notModified = () => {
    response.writeHead(304, {
      ...headers,
      ...(gzipped ? { "Content-Encoding": "gzip" } : {}),
    });
    response.end();
  };
  if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
    notModified();
    return;
  }
  // If-Modified-Since only when If-None-Match is absent (RFC
  // 9110 §13.1.3) and no Range is being served.
  if (!rangePresent && !request.headers["if-none-match"]) {
    const ims = Date.parse(request.headers["if-modified-since"] ?? "");
    if (
      Number.isFinite(ims) &&
      Math.floor(entry.lastModifiedMs / 1000) <= Math.floor(ims / 1000)
    ) {
      notModified();
      return;
    }
  }
  if (gzipped) {
    response.writeHead(200, {
      ...headers,
      "Content-Encoding": "gzip",
      "Accept-Ranges": "bytes",
      "Content-Length": entry.gz.length,
    });
    if (request.method === "HEAD") response.end();
    else response.end(entry.gz);
    return;
  }
  sendBufferWithRange(
    request,
    response,
    entry.body,
    headers,
    entry.etag,
    entry.lastModifiedMs,
  );
}
async function sendSitemap(request, response) {
  const origin = siteOrigin(request);
  try {
    const info = await stat(resolve(root, "sitemap.xml"));
    const key = `${origin}|${info.mtimeMs}|${info.size}`;
    let entry = sitemapBodyCache.get(key);
    if (!entry || entry.expires <= Date.now()) {
      if (!sitemapBodyInflight.has(key)) {
        sitemapBodyInflight.set(
          key,
          buildSitemap(origin, info)
            .then((body) => {
              const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
              // Council Loop 36 (E7 P3): Last-Modified churned
              // on every 60 s rebuild even when the body was
              // byte-identical, so If-Modified-Since clients
              // re-downloaded an unchanged sitemap forever.
              // When the content hash matches a cached build,
              // keep that build's Last-Modified — it is the
              // last time this exact body actually changed.
              const prior = [...sitemapBodyCache.values()].find(
                (cached) => cached.etag === etag,
              );
              const built = {
                body,
                gz: gzipSync(body),
                etag,
                lastModifiedMs: prior ? prior.lastModifiedMs : Date.now(),
                expires: Date.now() + 60_000,
              };
              // Bound the cache: origins are few (loopback /
              // allowlisted / fallback), drop stale keys.
              if (sitemapBodyCache.size >= 8) sitemapBodyCache.clear();
              sitemapBodyCache.set(key, built);
              return built;
            })
            .finally(() => sitemapBodyInflight.delete(key)),
        );
      }
      entry = await sitemapBodyInflight.get(key);
    }
    sendSitemapEntry(request, response, entry);
  } catch {
    await sendNotFound(request, response, new URL(request.url, "http://localhost"));
  }
}

async function sendRobots(request, response) {
  // FX4 (full scan 2026-12-06, W19): public/robots.txt is a template
  // whose sitemap line points at http://localhost:3000 — serving it
  // verbatim advertises localhost to crawlers. Rewrite the origin
  // to the resolved site origin, exactly like sendSitemap does
  // (Loop 27: never the raw Host/X-Forwarded-Proto headers).
  const origin = siteOrigin(request);
  try {
    const file = resolve(root, "robots.txt");
    const [raw, info] = await Promise.all([
      readFile(file, "utf8"),
      stat(file),
    ]);
    // Council Loop 32 (E5-32-6): belt-and-braces Disallow for
    // the API surface (noindex meta does not cover JSON). The
    // template is not edited here; inject if absent.
    const withApiDisallow = /^Disallow:\s*\/api\//m.test(raw)
      ? raw
      : raw.replace(/^Allow:\s*\/\s*$/m, "Allow: /\nDisallow: /api/");
    const body = Buffer.from(
      withApiDisallow.replaceAll("http://localhost:3000", origin),
    );
    sendBufferWithRange(
      request,
      response,
      body,
      {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": STATIC_CSP,
        "Cache-Control": "no-cache",
        // Loop 30: Host-varying body, as sendSitemap above.
        Vary: "Host",
        "Last-Modified": info.mtime.toUTCString(),
      },
      null,
      info.mtimeMs,
    );
  } catch {
    await sendNotFound(request, response, new URL(request.url, "http://localhost"));
  }
}

// Council Loop 32 (E5-32-6): /.well-known/security.txt (RFC
// 9116) + /security.txt alias. Contact is the site's own contact
// page on the resolved origin — no invented mailbox.
function sendSecurityTxt(request, response) {
  const origin = siteOrigin(request);
  const body = Buffer.from(
    [
      `Contact: ${origin}/commerce.html?view=contact`,
      `Canonical: ${origin}/.well-known/security.txt`,
      "Preferred-Languages: en, bn",
      "Expires: 2027-12-09T00:00:00.000Z",
      "",
    ].join("\n"),
  );
  sendBufferWithRange(
    request,
    response,
    body,
    {
      ...baseHeaders,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Security-Policy": STATIC_CSP,
      "Cache-Control": "no-cache",
      Vary: "Host",
    },
    null,
    null,
  );
}

// Council Loop 37 (S4, E7 P3): the origins the backend CORS
// allowlist echoes (verified against :3001) — shared by the
// static/uploads OPTIONS handler and the asset-404 envelope
// below. Deliberately NOT widened beyond this set.
const CORS_ALLOWLIST_ORIGINS = new Set([
  "https://nook.npcautomators.com",
  "http://localhost:3000",
]);
// Asset-shaped paths get the backend's JSON 404 envelope, not
// the branded HTML page: /uploads/*, the versioned-asset and
// icon trees, and any path whose extension is a known static
// type other than .html. A human navigation to a missing PAGE
// (no extension, or .html) still gets the HTML 404 — the
// distinction is the path shape only, never Accept/UA sniffing.
function isAssetPath(path) {
  if (!path) return false;
  if (
    path === "/uploads" ||
    path.startsWith("/uploads/") ||
    path.startsWith("/market-assets/") ||
    path.startsWith("/icons/")
  ) {
    return true;
  }
  const ext = extname(path).toLowerCase();
  return ext !== "" && ext !== ".html" && ext in mime;
}
function sendAssetNotFound(request, response) {
  // Same envelope + posture as a backend 404 (verified :3001):
  // JSON error, no-store, sandbox CSP, XFO DENY, ACAO only for
  // allowlisted origins (evil/absent Origin gets none), Vary
  // Origin so a shared cache cannot replay one origin's ACAO
  // verdict to another.
  const body = JSON.stringify({
    error: { code: "not_found", message: "not found" },
  });
  const origin = request.headers.origin;
  response.writeHead(404, {
    ...baseHeaders,
    "X-Frame-Options": "DENY",
    "Content-Type": "application/json",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Vary: "Origin",
    ...(origin && CORS_ALLOWLIST_ORIGINS.has(origin)
      ? { "Access-Control-Allow-Origin": origin }
      : {}),
  });
  if (request.method === "HEAD") response.end();
  else response.end(body);
}

async function sendNotFound(request, response, url = null, path = null) {
  const method = request.method;
  // Loop 37 S4: uploads/asset 404s are machine reads — JSON
  // envelope (above), never the 7 KB HTML page with no ACAO.
  let decodedPath = path;
  if (!decodedPath && url) {
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      decodedPath = url.pathname;
    }
  }
  if (isAssetPath(decodedPath)) {
    sendAssetNotFound(request, response);
    return;
  }
  // Serve the branded HTML 404 page for unknown paths. If it cannot be
  // read for any reason, fall back to the plain-text response.
  try {
    const page = resolve(root, "404.html");
    // Same versioned-asset rewrite as normal HTML (account-fix
    // 2026-12-09) so the 404 page never loads stale JS/CSS either.
    // Loop 33: + BN head/body for ?lang=bn and the manifest
    // link (injectNotFoundMeta); url is null on paths that
    // never parsed one (upload proxy), which still gets the
    // manifest link and the EN shell.
    const body = Buffer.from(
      injectNotFoundMeta(
        versionAssetRefs(await readFile(page, "utf8"), await assetVersion()),
        url,
      ),
    );
    // Council Loop 37 (S5, E7 P3): the 404 page bypassed gzip
    // entirely (7,042 B identity). It is text/html well over
    // the floor — compress like any other HTML, cached by body
    // hash (EN/BN + asset-version variants cannot collide),
    // Vary: Accept-Encoding on both variants.
    const gzipEligible = body.length > GZIP_MIN_BYTES;
    const wantGzip = gzipEligible && acceptsGzip(request);
    const outBody = wantGzip
      ? await cachedGzip(
          `404|${createHash("sha256").update(body).digest("hex")}`,
          async () => body,
        )
      : body;
    response.writeHead(404, {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      // Loop 30: the 404 shell is a real page (inline scripts,
      // same-origin assets) — it gets the HTML policy, not sandbox.
      "Content-Security-Policy": HTML_CSP,
      "Content-Length": outBody.length,
      "Cache-Control": "no-cache",
      ...(gzipEligible ? { Vary: "Accept-Encoding" } : {}),
      ...(wantGzip ? { "Content-Encoding": "gzip" } : {}),
    });
    if (method === "HEAD") response.end();
    else response.end(outBody);
  } catch {
    const body = "Not found";
    response.writeHead(404, {
      ...baseHeaders,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Security-Policy": STATIC_CSP,
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-cache",
    });
    if (method === "HEAD") response.end();
    else response.end(body);
  }
}

// Council Loop 28 (E7 P3): `//api/v1/products` returned the
// branded HTML 404 (6,896 B) instead of the API's JSON envelope —
// `new URL("//api/…", base)` parses `api` as the HOST, so the
// path never starts with /api/ and the proxy check misses it.
// Answer API-shaped double-slash paths with the backend's exact
// route-not-found envelope (58 B) and its API security headers.
function sendApiRouteNotFound(request, response, target) {
  const body = JSON.stringify({
    error: { code: "not_found", message: "route not found" },
  });
  // Council Loop 38 (S3, E7 P3): this FE-synthetic API 404
  // drifted from a backend API 404 — Cache-Control was
  // no-cache for public paths and there was no ACAO/Vary, so
  // cross-origin readers could not read the error. Match the
  // backend 404 posture (verified :3001 /api/v1/nope):
  // no-store, Vary: Origin, Accept-Language, ACAO only for
  // allowlisted origins. RateLimit-* is not minted here: this
  // response never reached the backend counter, and inventing
  // quota headers would be a false claim.
  const origin = request.headers.origin;
  response.writeHead(404, {
    ...baseHeaders,
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Vary: "Origin, Accept-Language",
    ...(origin && CORS_ALLOWLIST_ORIGINS.has(origin)
      ? { "Access-Control-Allow-Origin": origin }
      : {}),
  });
  if (request.method === "HEAD") response.end();
  else response.end(body);
}
const isDoubleSlashApiPath = (candidate) =>
  /^\/\/+api(?:\/|$)/i.test(candidate);

async function handleRequest(request, response) {
  // Loop 28: check the RAW target before URL parsing turns
  // `//api/…` into host=`api` (see sendApiRouteNotFound).
  if (isDoubleSlashApiPath((request.url ?? "").split("?")[0])) {
    sendApiRouteNotFound(request, response, request.url ?? "");
    return;
  }
  /* F100 L29 W1 (TOP, P1): a single `GET //` crashed the whole frontend —
     `new URL("//", base)` throws `TypeError: Invalid URL` and
     `decodeURIComponent("/%")` throws `URIError`, both OUTSIDE the try
     below, so the uncaught throw killed `node server.mjs` (watchdog
     revived it, but one malformed request took the site down). Parse +
     decode up front and answer 400 instead of crashing. */
  let url;
  let path;
  try {
    url = new URL(request.url, "http://localhost");
    path = decodeURIComponent(url.pathname);
  } catch {
    const body = "Bad request";
    response
      .writeHead(400, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": STATIC_CSP,
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-cache",
      })
      .end(body);
    return;
  }
  // Loop 28: encoded form (`/%2fapi/…` decodes to `//api/…`) gets
  // the same JSON envelope, not the HTML 404.
  if (isDoubleSlashApiPath(path)) {
    sendApiRouteNotFound(request, response, path);
    return;
  }
  // API calls are proxied to the backend (see proxyApi above) so the
  // browser never needs a direct :3001 connection (tunnel + https).
  // Council Loop 38 (S3, E7 P3): case-variant API paths
  // (/API/V1/PRODUCTS, /Api/…) fell through to the branded
  // HTML 404 with no ACAO, while the backend answers the same
  // path with the JSON envelope. API-shaped but not the exact
  // lowercase prefix = the same synthetic envelope as //api.
  if (
    /^\/api(?:\/|$)/i.test(path) &&
    path !== "/api" &&
    !path.startsWith("/api/")
  ) {
    sendApiRouteNotFound(request, response, path);
    return;
  }
  const shopSlash = path.match(/^\/shop\/([A-Za-z0-9-]{3,80})\/+$/);
  const shopCase = path.match(/^\/shop\/([A-Za-z0-9-]{3,80})$/);
  if (shopSlash || (shopCase && shopCase[1] !== shopCase[1].toLowerCase())) {
    const slug = (shopSlash || shopCase)[1].toLowerCase();
    response.writeHead(301, { Location: `/shop/${slug}` + url.search, "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : "Redirecting");
    return;
  }
  const shopMatch = path.match(/^\/shop\/([A-Za-z0-9-]{3,80})$/);
  if (shopMatch) { path = "/shop.html"; }
  // Affiliate short link (2026-12-15): /s/<code> -> track endpoint.
  // Query (UTM) is preserved; code charset is restricted so this
  // can never become an open redirect.
  const shortSlash = path.match(/^\/s\/([A-Za-z0-9-]{4,64})\/+$/);
  if (shortSlash) {
    response.writeHead(301, { Location: `/s/${shortSlash[1]}` + url.search, "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : "Redirecting");
    return;
  }
  const shortMatch = path.match(/^\/s\/([A-Za-z0-9-]{4,64})$/);
  if (shortMatch && !["GET", "HEAD"].includes(request.method)) {
    response.writeHead(405, { Allow: "GET, HEAD", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (shortMatch) {
    response.writeHead(302, {
      Location: "/api/v1/affiliate/track/" + shortMatch[1] + url.search,
      "Cache-Control": "no-store",
    });
    response.end();
    return;
  }
  if (path === "/api" || path.startsWith("/api/")) {
    // Loop 38 (S1): forward the re-encoded path, never the
    // decoded one (see encodeProxyPath); url.search is raw.
    await proxyApi(request, response, encodeProxyPath(path) + url.search);
    return;
  }
  // Council Loop 5 (SFE4, E8-P3-2): /health proxies to the backend so
  // monitoring through the public port sees backend health (was 404
  // HTML — the proxy only forwarded /api/v1/*). A down backend still
  // surfaces as proxyApi's 502, which is itself a health signal.
  // Council Loop 39 round 2: all six backend probe spellings
  // (/health, /health/, /healthz, /ready, /ready/, /readyz) proxy
  // the same way, exact-match only — the query is dropped exactly
  // as `/health` always dropped it, the Host header is stripped by
  // proxyApi as before (an evil Host is never reflected or
  // forwarded), and the backend's JSON + `no-store` pass through
  // (see PROBE_PATHS guards above). Near-miss paths (/healthz/,
  // /readyx, /HEALTH) are untouched and keep their HTML 404.
  if (isProbePath(path)) {
    await proxyApi(request, response, path);
    return;
  }
  // Council Loop 36 (E7 P3): OPTIONS preflight for /uploads
  // and static paths hit the 405 below with no CORS headers,
  // while the backend answers the same preflight 200 (API
  // OPTIONS already proxy there). Answer it here with
  // Access-Control-Allow-Origin only for the origins the
  // backend allowlists (verified against :3001: the public
  // origin + http://localhost:3000; every other Origin gets
  // no ACAO, exactly as direct). The origin set is
  // deliberately NOT widened beyond that.
  // Council Loop 37 (S3, E7 P3): this handler used to mirror
  // the API's allow-methods (GET,POST,PUT,PATCH,DELETE) on
  // paths that only ever serve GET/HEAD — a POST/DELETE
  // preflight passed, then the actual write 405'd. Advertise
  // exactly what these paths support: GET, HEAD, OPTIONS
  // (Allow header agrees). API OPTIONS still proxy to the
  // backend above, unchanged.
  if (request.method === "OPTIONS") {
    const origin = request.headers.origin;
    response.writeHead(200, {
      ...baseHeaders,
      Allow: "GET, HEAD, OPTIONS",
      "Content-Type": "application/json",
      "Content-Security-Policy": STATIC_CSP,
      "Content-Length": 0,
      "Cache-Control": "no-cache",
      Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      ...(origin && CORS_ALLOWLIST_ORIGINS.has(origin)
        ? { "Access-Control-Allow-Origin": origin }
        : {}),
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "authorization,content-type,accept",
      "Access-Control-Max-Age": 3600,
    });
    response.end();
    return;
  }
  if (!["GET", "HEAD"].includes(request.method)) {
    const body = "Method not allowed";
    response
      .writeHead(405, {
        ...baseHeaders,
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": STATIC_CSP,
        "Content-Length": Buffer.byteLength(body),
        // Loop 29 (E7 P3-1/3): error responses carry an explicit
        // Cache-Control so intermediaries cannot heuristically
        // cache a 405.
        "Cache-Control": "no-cache",
      })
      .end(body);
    return;
  }
  try {
    // Scan 2026-12-18 (Node P2): portal isolation was root-only —
    // /admin.html served 200 on the main host. The admin shell is
    // served ONLY on the admin (dot/hyphen) subdomains; loopback
    // stays allowed for local dev. Every other public host gets
    // the plain branded 404, exactly like a missing page.
    {
      const host = (request.headers.host ?? "")
        .trim()
        .toLowerCase()
        .split(":")[0]
        .replace(/\.$/, "");
      // Portal separation 2026-12-20: seller portal own subdomain
      // (Daraz/AliExpress model). One account, role-gated: seller
      // host serves only seller/seller-register views; main host
      // seller views redirect to seller portal. Buyer stays main.
      const sellerHost =
        host === "seller.nook.npcautomators.com" ||
        host === "seller-nook.npcautomators.com";
      const view = url.searchParams.get("view");
      if (sellerHost && (path === "/" || path === "/index.html" || path === "/shop.html")) {
        // Batch A 2026-12-21: marketplace links (footer SuperDeals/
        // Nook Choice, department/search) carry a query — send those
        // to the main marketplace preserving it instead of bouncing
        // to Seller Center and dropping the query. Bare root is the
        // seller portal home.
        if (url.search) {
          const loc = "https://nook.npcautomators.com/" + url.search;
          response.writeHead(302, { ...baseHeaders, Location: loc, "Cache-Control": "no-cache" });
          response.end(request.method === "HEAD" ? undefined : `Redirecting to ${loc}`);
          return;
        }
        sendRedirect(response, "/commerce.html?view=seller");
        return;
      }
      if (sellerHost && path === "/commerce.html" && view !== "seller" && view !== "seller-register") {
        const loc = "https://nook.npcautomators.com/commerce.html" + url.search;
        response.writeHead(302, { ...baseHeaders, Location: loc, "Cache-Control": "no-cache" });
        response.end(request.method === "HEAD" ? undefined : `Redirecting to ${loc}`);
        return;
      }
      if (!sellerHost && host === "nook.npcautomators.com" && path === "/commerce.html" && (view === "seller" || view === "seller-register")) {
        const loc = "https://seller-nook.npcautomators.com/commerce.html" + url.search;
        response.writeHead(302, { ...baseHeaders, Location: loc, "Cache-Control": "no-cache" });
        response.end(request.method === "HEAD" ? undefined : `Redirecting to ${loc}`);
        return;
      }
      const adminHost =
        host === "admin.nook.npcautomators.com" ||
        host === "admin-nook.npcautomators.com";
      const loopbackHost =
        host === "localhost" || host === "127.0.0.1" || host === "[::1]";
      if (
        (path === "/admin.html" || path === "/admin") &&
        !adminHost &&
        !loopbackHost
      ) {
        await sendNotFound(request, response, url, path);
        return;
      }
    }
    // FIX-B1 redirects (see sendRedirect): short help/policy URLs
    // land on the matching commerce view instead of 404ing.
    if (path === "/help") {
      sendRedirect(response, "/commerce.html?view=help");
      return;
    }
    if (path === "/returns-policy") {
      sendRedirect(response, "/commerce.html?view=returns-policy");
      return;
    }
    // Affiliate SEO (2026-12-16): easy programme URL (with or
    // without trailing slash) 301-redirects to the canonical
    // programme URL, preserving lang and any other query params
    // (a stray view param is replaced, never duplicated). The
    // old URL keeps working and stays canonical everywhere —
    // canonical/OG/hreflang/sitemap all name ?view=affiliate,
    // which is also what suite routing keys off.
    if (/^\/affiliate-programme\/*$/.test(path)) {
      const params = new URLSearchParams(url.search);
      params.delete("view");
      const rest = params.toString();
      const location =
        "/commerce.html?view=affiliate" + (rest ? `&${rest}` : "");
      response.writeHead(301, {
        ...baseHeaders,
        Location: location,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": STATIC_CSP,
        "Cache-Control": "no-cache",
      });
      response.end(
        request.method === "HEAD" ? undefined : `Redirecting to ${location}`,
      );
      return;
    }
    // Product name URLs + public leaderboard (2026-12-16).
    // Leaderboard first: the extensionless rule below would
    // otherwise 301 /affiliate-leaderboard to the .html file,
    // but the extensionless URL is the canonical one.
    if (/^\/affiliate-leaderboard\/*$/.test(path)) {
      if (path !== "/affiliate-leaderboard") {
        const location = `/affiliate-leaderboard${url.search}`;
        response.writeHead(301, {
          ...baseHeaders,
          Location: location,
          "Cache-Control": "no-cache",
        });
        response.end(request.method === "HEAD" ? undefined : `Redirecting to ${location}`);
        return;
      }
      path = "/affiliate-leaderboard.html";
    } else if (path === "/affiliate-leaderboard.html") {
      const location = `/affiliate-leaderboard${url.search}`;
      response.writeHead(301, {
        ...baseHeaders,
        Location: location,
        "Cache-Control": "no-cache",
      });
      response.end(request.method === "HEAD" ? undefined : `Redirecting to ${location}`);
      return;
    }
    // Legacy product URL -> slug URL. Only a backend-proven
    // product redirects (bogus/unverifiable keeps serving the
    // fail-closed noindex shell, exactly as before). Every
    // non-identity param is preserved verbatim — ref/aff/mode
    // (affiliate attribution + bulk mode), lang, utm_*, anything
    // — so tracking can never break across the redirect; only
    // view/id drop, because identity now lives in the path and
    // the pretty page's boot script re-adds them client-side.
    if (
      path === "/commerce.html" &&
      url.searchParams.get("view") === "product" &&
      url.searchParams.get("id")
    ) {
      const id = url.searchParams.get("id");
      const verdict = await verifyEntity("product", id);
      if (verdict.state === "valid") {
        const params = new URLSearchParams(url.search);
        params.delete("view");
        params.delete("id");
        const rest = params.toString();
        const location =
          productPath(verdict.name, id) + (rest ? `?${rest}` : "");
        response.writeHead(301, {
          ...baseHeaders,
          Location: location,
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Security-Policy": STATIC_CSP,
          "Cache-Control": "no-cache",
        });
        response.end(
          request.method === "HEAD" ? undefined : `Redirecting to ${location}`,
        );
        return;
      }
    }
    // Pretty product URL: /product/<slug>-<id> serves the
    // commerce product view; /p/<slug>-<id>, a stale/wrong slug,
    // an id-only segment and trailing slashes all 301 to the
    // one canonical spelling (query preserved verbatim, so
    // ?ref= attribution survives). A proven-bogus id is a true
    // 404; a backend error serves the noindex shell instead of
    // 404ing a maybe-real product. Serving rewrites the local
    // path to the commerce shell and stamps view/id into the
    // server-side url (injectCommerceMeta + canonical); the
    // browser URL is untouched — the boot script injected by
    // injectCommerceMeta adds view/id client-side.
    const productRoute = path.match(/^\/(product|p)\/([^/]+?)\/*$/);
    if (productRoute) {
      const { id, verdict } = await resolveProductSegment(productRoute[2]);
      if (verdict.state === "bogus") {
        await sendNotFound(request, response, url, path);
        return;
      }
      if (verdict.state === "valid") {
        const canonicalPath = productPath(verdict.name, id);
        if (path !== canonicalPath) {
          const location = canonicalPath + url.search;
          response.writeHead(301, {
            ...baseHeaders,
            Location: location,
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Security-Policy": STATIC_CSP,
            "Cache-Control": "no-cache",
          });
          response.end(
            request.method === "HEAD" ? undefined : `Redirecting to ${location}`,
          );
          return;
        }
      }
      url.searchParams.set("view", "product");
      if (id) url.searchParams.set("id", id);
      path = "/commerce.html";
    }
    // Council Loop 34 (E5 P3): extensionless page URLs 404ed
    // (/terms, /privacy — the shape users and external sites
    // guess). 301 to the .html canonical when that file really
    // exists (query preserved, trailing slash tolerated);
    // /index goes home, not to /index.html. The whitelist
    // shape (single segment or /w/<slug>, word chars + hyphen)
    // plus the existence check keep bogus paths on their 404
    // and can never mint an off-site Location.
    {
      const bare = path.replace(/\/+$/, "");
      if (bare === "/index") {
        const location = `/${url.search}`;
        response.writeHead(301, {
          ...baseHeaders,
          Location: location,
          "Cache-Control": "no-cache",
        });
        response.end(request.method === "HEAD" ? undefined : `Redirecting to ${location}`);
        return;
      }
      if (/^\/(?:w\/)?[\w-]+$/.test(bare)) {
        const target = `${bare}.html`;
        try {
          const info = await stat(resolve(root, `.${target}`));
          if (info.isFile()) {
            const location = target + url.search;
            response.writeHead(301, {
              ...baseHeaders,
              Location: location,
              "Cache-Control": "no-cache",
            });
            response.end(
              request.method === "HEAD" ? undefined : `Redirecting to ${location}`,
            );
            return;
          }
        } catch {
          // No such page: fall through to the normal 404.
        }
      }
    }
    // Seller images are proxied to the backend (see proxyUpload above);
    // everything else is served from ./public/.
    if (path === "/uploads" || path.startsWith("/uploads/")) {
      await proxyUpload(request, response, path);
      return;
    }
    // Loop 33 (E5-33-3): slash variants 301 to the canonical
    // path (see slashCanonicalRedirect) instead of serving an
    // unpatched duplicate head.
    if (await slashCanonicalRedirect(request, response, url, path)) {
      return;
    }
    // Sitemap locs are rewritten to the resolved site origin (see
    // sendSitemap/siteOrigin) — never serve the localhost template
    // verbatim, and never reflect raw Host/X-Forwarded-Proto.
    if (path === "/sitemap.xml") {
      await sendSitemap(request, response);
      return;
    }
    // Same origin rewrite for robots.txt (see sendRobots): its
    // sitemap line must name this host, not localhost.
    if (path === "/robots.txt") {
      await sendRobots(request, response);
      return;
    }
    if (path === "/.well-known/security.txt" || path === "/security.txt") {
      sendSecurityTxt(request, response);
      return;
    }
    // Council Loop 41 round 2 (FE-4 handoff): iOS/Safari probe
    // the conventional root /apple-touch-icon.png even though
    // every page links /icons/apple-touch-icon.png — the probe
    // 404ed. Alias it to the same 180x180 file; the normal
    // static path below gives it image/png, ETag/range/304 and
    // (via the cacheControl guard) the same 1h must-revalidate
    // policy as the linked path, never immutable.
    const portalHost = (request.headers.host ?? "").trim().toLowerCase().split(":")[0];
    const portalRoot =
      portalHost === "admin.nook.npcautomators.com" ||
      portalHost === "admin-nook.npcautomators.com"
        ? "/admin.html"
        : portalHost === "affiliate.nook.npcautomators.com" ||
            portalHost === "affiliate-nook.npcautomators.com"
          ? "/affiliate.html"
          : "/index.html";
    const servedPath =
      path === "/apple-touch-icon.png"
        ? "/icons/apple-touch-icon.png"
        : unversionAssetPath(path);
    const file = resolve(
      root,
      "." + (servedPath === "/" ? portalRoot : servedPath),
    );
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) {
      await sendNotFound(request, response, url, path);
      return;
    }
    const info = await stat(file);
    const type = mime[extname(file)];
    if (!info.isFile() || !type) {
      await sendNotFound(request, response, url, path);
      return;
    }
    // Account-fix 2026-12-09: HTML is rewritten with versioned asset
    // URLs (see assetVersion above), so its ETag must cover the
    // rewritten body — otherwise a revalidation after a version bump
    // would 304 and keep serving the old asset references.
    let htmlBody = null;
    let version = null;
    let metaInjected = false;
    if (type.startsWith("text/html")) {
      version = await assetVersion();
      const rewritten = versionAssetRefs(
        await readFile(file, "utf8"),
        version,
      );
      // Loop 30 (fix-server): per-view meta for home/commerce
      // (see injectPageMeta). The body now also varies by query
      // (view/id/lang) and Host (resolved origin), which the
      // ETag/gzip-key/Vary handling below accounts for.
      const injected = await injectPageMeta(rewritten, servedPath, request, url);
      metaInjected = injected !== null;
      htmlBody = Buffer.from(injected ?? rewritten);
    }
    // Loop 30: hash the exact rewritten HTML bytes. Length+mtime
    // alone collided across meta variants (view=product&id=111 vs
    // id=222 are the same length with different canonicals), which
    // would 304 / serve a cached gzip of the wrong view.
    const htmlHash = htmlBody
      ? createHash("sha256").update(htmlBody).digest("hex")
      : null;
    const etag = htmlBody
      ? `"${htmlHash}-${version}"`
      : `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    // Council Loop 29 (E7 P3-6): rewritten HTML ignored
    // If-Modified-Since entirely (only the ETag revalidated), so
    // IMS-only clients re-downloaded `/` every time despite the
    // Last-Modified we sent. The rewritten body's inputs are the
    // template AND the asset version, so its effective mtime is
    // max(template, sw.js) — a CACHE_VERSION bump touches sw.js
    // and moves Last-Modified with it, so an IMS 304 can never
    // strand pre-bump asset URLs. (assetVersion() above refreshed
    // assetVersionCache.mtimeMs from sw.js; -1 if unreadable.)
    const effectiveMtimeMs = htmlBody
      ? Math.max(info.mtimeMs, assetVersionCache.mtimeMs)
      : info.mtimeMs;
    const lastModified = new Date(effectiveMtimeMs).toUTCString();
    const mediaType = type.split(";")[0];
    const bodySize = htmlBody ? htmlBody.length : info.size;
    // Council Loop 37 (S5, E7 P3): the manifest IS a
    // compressible type but at 792 B sat under the 1 KB floor,
    // so it never gzipped (792 -> ~377 B). It is fetched on
    // every install/first visit and the gzipped body is cached,
    // so it gets a lower floor. favicon.ico stays identity by
    // design: it embeds PNGs and gzip makes it larger
    // (1,809 -> 1,810 B measured), so .ico is not compressible.
    const gzipFloor =
      mediaType === "application/manifest+json" ? 256 : GZIP_MIN_BYTES;
    const gzipEligible =
      compressible.has(mediaType) && bodySize > gzipFloor;
    // Loop 30 (fix-server): a valid Range is served as an identity
    // slice (206/416 below), never gzipped — byte ranges address
    // the selected representation, and slicing the identity body
    // keeps Content-Range/ETag honest without range-over-gzip
    // ambiguity. A malformed/multi-range or stale-If-Range request
    // parses to null and keeps the normal gzip/full-body path.
    const range = rangeForRequest(
      request,
      bodySize,
      etag,
      effectiveMtimeMs,
    );
    const wantGzip = gzipEligible && acceptsGzip(request) && !range;
    const headers = {
      ...baseHeaders,
      "Content-Type": type,
      // Loop 30: static CSP (see HTML_CSP/STATIC_CSP above).
      "Content-Security-Policy": staticCsp(servedPath, type),
      "Accept-Ranges": "bytes",
      // Loop 28 (E8 P3): versioned asset URLs are immutable.
      // Loop 41 round 2: the apple-touch alias also makes
      // servedPath !== path, but it is NOT content-versioned —
      // exclude it from the immutable policy above.
      // Logical scan 2026-12-14: immutable ONLY for the current
      // CACHE_VERSION; a future/foreign version URL must not poison
      // caches for a year with today's bytes.
      "Cache-Control": cacheControl(
        type,
        servedPath !== path &&
          path !== "/apple-touch-icon.png" &&
          path.startsWith(`/market-assets/${await assetVersion()}/`),
      ),
      // Loop 28 (E7 P3): strong ETag per variant — gzip gets
      // `"<inner>-gz"`, identity keeps the base tag, so a strong
      // validator never names two different byte streams.
      ETag: variantEtag(etag, wantGzip),
      "Last-Modified": lastModified,
    };
    // Vary whenever the response can differ by Accept-Encoding
    // (304s included), not only when this client asked for gzip —
    // otherwise a shared cache could serve the gzipped variant to
    // an identity-only client. Loop 30: meta-injected HTML also
    // varies by Host (the resolved canonical origin), merged —
    // never replacing Accept-Encoding.
    const staticVary = mergeVary(
      gzipEligible ? "Accept-Encoding" : null,
      metaInjected ? ["Host"] : [],
    );
    if (staticVary) headers["Vary"] = staticVary;
    // Conditional requests: a matching ETag (or a fresh-enough
    // Last-Modified) gets a bodyless 304 instead of a re-download.
    // Loop 28 (E7 P3): weak/list/`*` If-None-Match now matches
    // (weak comparison, RFC 9110) against THIS variant's tag —
    // `W/"…"` used to fall through to a full 200.
    const noneMatch = request.headers["if-none-match"];
    if (ifNoneMatchMatches(noneMatch, headers.ETag)) {
      if (wantGzip) headers["Content-Encoding"] = "gzip";
      response.writeHead(304, headers).end();
      return;
    }
    const since = request.headers["if-modified-since"];
    const sinceMs = since ? Date.parse(since) : NaN;
    if (
      // If-None-Match takes precedence: IMS is ignored when INM
      // is present (RFC 9110 §13.1.3). HTML is included now that
      // its Last-Modified covers the asset version (see
      // effectiveMtimeMs above); an unparseable date never 304s.
      // Loop 30: meta-injected HTML is excluded — its body varies
      // by query/Host at the same mtime, so a date alone cannot
      // prove the client's copy is this view's; the hash ETag
      // above still revalidates it exactly.
      !metaInjected &&
      !noneMatch &&
      Number.isFinite(sinceMs) &&
      sinceMs >= Math.floor(effectiveMtimeMs / 1000) * 1000
    ) {
      if (wantGzip) headers["Content-Encoding"] = "gzip";
      response.writeHead(304, headers).end();
      return;
    }
    // Loop 30 (fix-server): answer the range verdict. 416 carries
    // the complete length; 206 slices the in-memory HTML or
    // streams exactly [start, end] from disk. HEAD reports the
    // same headers with no body. Conditional 304s above already
    // took precedence, per RFC 9110 §13.2.2 evaluation order.
    if (range?.unsatisfiable) {
      const text = "Range not satisfiable";
      response.writeHead(416, {
        ...headers,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Range": `bytes */${bodySize}`,
        "Content-Length": Buffer.byteLength(text),
      });
      if (request.method === "HEAD") response.end();
      else response.end(text);
      return;
    }
    if (range) {
      response.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${range.start}-${range.end}/${bodySize}`,
        "Content-Length": range.end - range.start + 1,
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      if (htmlBody) {
        response.end(htmlBody.subarray(range.start, range.end + 1));
        return;
      }
      createReadStream(file, { start: range.start, end: range.end })
        .on("error", () => response.destroy())
        .pipe(response);
      return;
    }
    // Loop 26 (E8 P3): gzipped bodies are cached by
    // path+mtime+size (+version/body-hash for rewritten HTML —
    // Loop 30: the hash, not just length, so same-length meta
    // variants can never share a gzipped body) — see cachedGzip.
    // On a hit neither readFile nor gzipSync runs.
    const gzippedBody = () =>
      cachedGzip(
        `${file}|${info.mtimeMs}|${info.size}|${htmlBody ? `${version}|${htmlHash}` : ""}`,
        async () => htmlBody ?? (await readFile(file)),
      );
    if (request.method === "HEAD") {
      if (wantGzip) {
        // HEAD must report the size GET would return, so compress
        // the body even though it is discarded.
        const body = await gzippedBody();
        headers["Content-Encoding"] = "gzip";
        headers["Content-Length"] = body.length;
      } else {
        headers["Content-Length"] = bodySize;
      }
      response.writeHead(200, headers).end();
      return;
    }
    if (wantGzip) {
      const body = await gzippedBody();
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = body.length;
      response.writeHead(200, headers).end(body);
      return;
    }
    headers["Content-Length"] = bodySize;
    response.writeHead(200, headers);
    if (htmlBody) {
      response.end(htmlBody);
      return;
    }
    createReadStream(file)
      .on("error", () => response.destroy())
      .pipe(response);
  } catch (error) {
    // stat() throws for a missing file — that is the normal 404
    // path. Anything else is logged (pathname only) and still
    // answered as 404/500 below rather than crashing the process.
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      logEvent("error", "static_handler_failed", {
        method: request.method,
        path,
        error: String(error?.message ?? error).slice(0, 200),
      });
    }
    if (!response.headersSent && !response.destroyed) {
      await sendNotFound(request, response, url, path);
    } else if (!response.writableEnded) {
      response.destroy();
    }
  }
}
// Scan 2026-12-18 (Node P2): no top-level handler catch — one
// backend abort / unexpected throw outside the static try (API
// proxy, meta injection, sitemap) crashed the whole frontend.
// Every request now funnels through this catch: log pathname
// only, answer 500 if nothing was sent, never take the process
// down for one request.
const server = createServer((request, response) => {
  const startedAt = Date.now();
  response.once("finish", () => {
    if (response.statusCode >= 500) {
      logEvent("error", "request_5xx", {
        method: request.method,
        path: (request.url ?? "").split("?")[0].slice(0, 200),
        status: response.statusCode,
        ms: Date.now() - startedAt,
      });
    }
  });
  handleRequest(request, response).catch((error) => {
    logEvent("error", "handler_failed", {
      method: request.method,
      path: (request.url ?? "").split("?")[0].slice(0, 200),
      error: String(error?.message ?? error).slice(0, 200),
    });
    if (!response.headersSent && !response.destroyed) {
      const body = "Internal server error";
      response
        .writeHead(500, {
          ...baseHeaders,
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Security-Policy": STATIC_CSP,
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
        })
        .end(request.method === "HEAD" ? undefined : body);
    } else if (!response.writableEnded) {
      response.destroy();
    }
  });
});
// Slow-loris bounds: headers must complete in 30 s; a whole
// request (incl. the 150 s KYC upload read deadline) in 300 s.
server.headersTimeout = 30_000;
server.requestTimeout = 300_000;
server.keepAliveTimeout = 5_000;
server.on("clientError", (error, socket) => {
  logEvent("error", "client_error", {
    error: String(error?.message ?? error).slice(0, 200),
  });
  if (socket.writable) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  } else {
    socket.destroy();
  }
});
process.on("unhandledRejection", (reason) => {
  logEvent("error", "unhandled_rejection", {
    error: String(reason?.message ?? reason).slice(0, 200),
  });
});
// Graceful shutdown: stop accepting, drain in-flight requests,
// force-exit after 10 s so the watchdog restart is never blocked
// by a parked socket. SIGTERM is what pkill/systemd send.
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("info", "shutdown_started", { signal });
  const force = setTimeout(() => {
    logEvent("error", "shutdown_forced", { signal });
    process.exit(1);
  }, 10_000);
  force.unref?.();
  server.close(() => {
    clearTimeout(force);
    logEvent("info", "shutdown_complete", { signal });
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
// Buyer-seller chat WebSocket (2026-12-22): raw upgrade TCP proxy for
// /api/v1/chat/ws ONLY. The normal /api proxy strips the upgrade header
// (hop-by-hop), so WS needs this dedicated path. Ticket auth happens in
// the Rust backend; this layer only forwards bytes.
server.on("upgrade", (request, socket, head) => {
  const path = (request.url ?? "").split("?")[0];
  if (path !== "/api/v1/chat/ws") { socket.destroy(); return; }
  let backend;
  try { backend = new URL(backendUrl); } catch { socket.destroy(); return; }
  const upstream = netConnect(Number(backend.port || 3001), backend.hostname, () => {
    const headers = { ...request.headers, host: backend.host };
    const lines = [`GET ${request.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) v.forEach((x) => lines.push(`${k}: ${x}`));
      else if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Nook is live at http://localhost:${port} (trusted proxy peers for forwarded client IP: ${trustProxy.describe})`,
  ),
);
