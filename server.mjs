import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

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
// HTML/XML/TXT change most often and are tiny; revalidate every load.
// JS/CSS are the app itself — a stale copy strands the whole site on a
// blank page (P0-RENDER 2026-11-30), so they are never cached either.
// Images/fonts may be cached for an hour — ETag + must-revalidate keep
// them fresh after that.
function cacheControl(type) {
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
//   /market-assets/nook-v85/auth.js?v=nook-v85
// The version is a PATH segment, not only a query: the already-
// installed old service worker matches its shell cache with
// `ignoreSearch: true`, so a query-only change would still be served
// the old cached file; a new path misses that cache and the
// Cloudflare cache alike. Bump CACHE_VERSION in public/sw.js on any
// shell change (existing rule) and the URLs roll automatically —
// this reads the version from sw.js, cached by its mtime.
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
  return html.replace(
    /((?:src|href)=")\/market-assets\/([A-Za-z0-9_.-]+\.(?:js|css))(?:\?[^"]*)?(")/g,
    `$1/market-assets/${version}/$2?v=${version}$3`,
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
const baseHeaders = {
  "X-Content-Type-Options": "nosniff",
  // 2026-11-29 audit: no framing — the shop must not be iframed by
  // another site (clickjacking). SAMEORIGIN: no same-origin framing is
  // used today, DENY would be equally safe; SAMEORIGIN is the
  // conservative choice if an embed is ever added deliberately.
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};
// NOTE (2026-11-29 audit): no Content-Security-Policy here — the pages
// run inline scripts/styles, so a strict CSP would break the app and a
// loose one would add nothing. If the frontend is ever bundled with
// nonces/hashes, add a real CSP then.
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
const safeUploadName = (name) =>
  name.length > 0 &&
  name.length <= 64 &&
  !name.includes("..") &&
  /^[A-Za-z0-9._-]+$/.test(name);

async function proxyUpload(request, response, path) {
  const name = path.slice("/uploads/".length);
  if (!safeUploadName(name) || name.includes("/")) {
    await sendNotFound(response, request.method);
    return;
  }
  let upstream;
  try {
    upstream = await fetch(`${backendUrl}/uploads/${encodeURIComponent(name)}`, {
      method: request.method,
      headers: {
        ...(request.headers["if-none-match"]
          ? { "if-none-match": request.headers["if-none-match"] }
          : {}),
        ...(request.headers["if-modified-since"]
          ? { "if-modified-since": request.headers["if-modified-since"] }
          : {}),
      },
    });
  } catch {
    const body = "Backend unavailable";
    response
      .writeHead(502, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-cache",
      })
      .end(body);
    return;
  }
  if (upstream.status === 404) {
    await sendNotFound(response, request.method);
    return;
  }
  const headers = {
    ...baseHeaders,
    "Content-Type":
      upstream.headers.get("content-type") ?? "application/octet-stream",
    "Cache-Control": "public, max-age=3600, must-revalidate",
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["Content-Length"] = length;
  const etag = upstream.headers.get("etag");
  if (etag) headers.ETag = etag;
  if (request.method === "HEAD") {
    response.writeHead(upstream.status, headers).end();
    return;
  }
  const body = Buffer.from(await upstream.arrayBuffer());
  if (!headers["Content-Length"]) headers["Content-Length"] = body.length;
  response.writeHead(upstream.status, headers).end(body);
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
      "Cache-Control": "no-cache",
      Connection: "close",
      ...extraHeaders,
    })
    .end(text);
}

function sendPayloadTooLarge(request, response, limit) {
  sendProxyJsonReject(
    request,
    response,
    413,
    "payload_too_large",
    `request body too large (max ${limit / MIB} MB)`,
    limit,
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
    sendPayloadTooLarge(request, response, limit);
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
    sendPayloadTooLarge(request, response, limit);
    return;
  }
  if (read.aborted) {
    response.destroy();
    return;
  }
  const body = read.body;
  let upstream;
  try {
    const headers = { ...request.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["content-length"];
    // FX4 (full scan 2026-12-06, P0-2): forward the real client IP
    // so the backend's per-IP rate limits are per-user, not one
    // shared 127.0.0.1 bucket. The incoming chain is preserved and
    // the TCP peer appended, per X-Forwarded-For convention.
    // Account-fix 2026-12-09: the FIRST XFF entry is client-supplied
    // and spoofable (Cloudflare appends the real client), so the
    // backend now prefers `CF-Connecting-IP` (set by Cloudflare,
    // forwarded untouched in `headers` above) and otherwise takes
    // the last non-loopback XFF hop. It trusts these headers only
    // from this loopback proxy (see main.rs trusted_proxy_ip).
    const incomingXff = request.headers["x-forwarded-for"];
    const peerIp = request.socket.remoteAddress;
    if (peerIp) {
      headers["x-forwarded-for"] = incomingXff
        ? `${incomingXff}, ${peerIp}`
        : peerIp;
    }
    // Pinggy forwards bodiless POSTs as chunked; forwarding the
    // transfer-encoding header with a buffered (empty) body makes
    // undici fetch throw, which the catch below turns into a 502.
    // Strip it: fetch sets Content-Length from the buffered body.
    delete headers["transfer-encoding"];
    upstream = await fetch(`${backendUrl}${target}`, {
      method: request.method,
      headers,
      body,
    });
  } catch {
    const text = "Backend unavailable";
    response
      .writeHead(502, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(text),
        "Cache-Control": "no-cache",
      })
      .end(text);
    return;
  }
  const payload = Buffer.from(await upstream.arrayBuffer());
  const headers = {
    ...baseHeaders,
    "Content-Type":
      upstream.headers.get("content-type") ?? "application/json",
    "Cache-Control": "no-cache",
    "Content-Length": payload.length,
  };
  // Council Loop 1 (F17 / E15 P3): the backend emits RateLimit-* on
  // counted read GETs and Retry-After on 429s — forward them so live
  // clients actually see them. Everything else upstream is still
  // dropped (only content-type/length are passed through above).
  // Council Loop 5 (SFE4, E8-P2-2): also forward server-timing — the
  // backend emits it on every response and the proxy was dropping it.
  // Council Loop 6 (SFE4, E8-P1-2): also forward allow — the backend
  // emits it on 405s and the proxy was dropping it on all 8 probes.
  for (const name of [
    "allow",
    "retry-after",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "server-timing",
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  response.writeHead(upstream.status, headers);
  if (request.method === "HEAD") response.end();
  else response.end(payload);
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
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-cache",
    })
    .end(body);
}

async function sendSitemap(request, response) {
  // Loop 20 W1 (P3): public/sitemap.xml is a template whose locs use
  // the local origin — serving it verbatim would advertise
  // http://localhost:3000 on the live site. Rewrite the origin from
  // this request (Host header, X-Forwarded-Proto when a tunnel sets
  // it) so every host serves its own correct absolute locs.
  const proto = (request.headers["x-forwarded-proto"] ?? "http")
    .split(",")[0]
    .trim();
  const host = request.headers.host ?? "localhost:3000";
  const origin = `${proto || "http"}://${host}`;
  try {
    const raw = await readFile(resolve(root, "sitemap.xml"), "utf8");
    const body = raw.replaceAll("http://localhost:3000", origin);
    response.writeHead(200, {
      ...baseHeaders,
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-cache",
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
  } catch {
    await sendNotFound(response, request.method);
  }
}

async function sendRobots(request, response) {
  // FX4 (full scan 2026-12-06, W19): public/robots.txt is a template
  // whose sitemap line points at http://localhost:3000 — serving it
  // verbatim advertises localhost to crawlers. Rewrite the origin
  // from this request, exactly like sendSitemap does.
  const proto = (request.headers["x-forwarded-proto"] ?? "http")
    .split(",")[0]
    .trim();
  const host = request.headers.host ?? "localhost:3000";
  const origin = `${proto || "http"}://${host}`;
  try {
    const raw = await readFile(resolve(root, "robots.txt"), "utf8");
    const body = raw.replaceAll("http://localhost:3000", origin);
    response.writeHead(200, {
      ...baseHeaders,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-cache",
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
  } catch {
    await sendNotFound(response, request.method);
  }
}

async function sendNotFound(response, method) {
  // Serve the branded HTML 404 page for unknown paths. If it cannot be
  // read for any reason, fall back to the plain-text response.
  try {
    const page = resolve(root, "404.html");
    // Same versioned-asset rewrite as normal HTML (account-fix
    // 2026-12-09) so the 404 page never loads stale JS/CSS either.
    const body = Buffer.from(
      versionAssetRefs(await readFile(page, "utf8"), await assetVersion()),
    );
    response.writeHead(404, {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
    });
    if (method === "HEAD") response.end();
    else response.end(body);
  } catch {
    const body = "Not found";
    response
      .writeHead(404, {
        ...baseHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-cache",
      })
      .end(body);
  }
}

createServer(async (request, response) => {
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
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-cache",
      })
      .end(body);
    return;
  }
  // API calls are proxied to the backend (see proxyApi above) so the
  // browser never needs a direct :3001 connection (tunnel + https).
  if (path === "/api" || path.startsWith("/api/")) {
    await proxyApi(request, response, path + url.search);
    return;
  }
  // Council Loop 5 (SFE4, E8-P3-2): /health proxies to the backend so
  // monitoring through the public port sees backend health (was 404
  // HTML — the proxy only forwarded /api/v1/*). A down backend still
  // surfaces as proxyApi's 502, which is itself a health signal.
  if (path === "/health") {
    await proxyApi(request, response, "/health");
    return;
  }
  if (!["GET", "HEAD"].includes(request.method)) {
    const body = "Method not allowed";
    response
      .writeHead(405, {
        ...baseHeaders,
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
      })
      .end(body);
    return;
  }
  try {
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
    // Seller images are proxied to the backend (see proxyUpload above);
    // everything else is served from ./public/.
    if (path === "/uploads" || path.startsWith("/uploads/")) {
      await proxyUpload(request, response, path);
      return;
    }
    // Sitemap locs are rewritten to the request's own origin (see
    // sendSitemap) — never serve the localhost template verbatim.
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
    const servedPath = unversionAssetPath(path);
    const file = resolve(
      root,
      "." + (servedPath === "/" ? "/index.html" : servedPath),
    );
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) {
      await sendNotFound(response, request.method);
      return;
    }
    const info = await stat(file);
    const type = mime[extname(file)];
    if (!info.isFile() || !type) {
      await sendNotFound(response, request.method);
      return;
    }
    // Account-fix 2026-12-09: HTML is rewritten with versioned asset
    // URLs (see assetVersion above), so its ETag must cover the
    // rewritten body — otherwise a revalidation after a version bump
    // would 304 and keep serving the old asset references.
    let htmlBody = null;
    let version = null;
    if (type.startsWith("text/html")) {
      version = await assetVersion();
      htmlBody = Buffer.from(
        versionAssetRefs(await readFile(file, "utf8"), version),
      );
    }
    const etag = htmlBody
      ? `"${htmlBody.length.toString(16)}-${version}-${Math.floor(info.mtimeMs).toString(16)}"`
      : `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const lastModified = info.mtime.toUTCString();
    const headers = {
      ...baseHeaders,
      "Content-Type": type,
      "Cache-Control": cacheControl(type),
      ETag: etag,
      "Last-Modified": lastModified,
    };
    // Conditional requests: a matching ETag (or a fresh-enough
    // Last-Modified) gets a bodyless 304 instead of a re-download.
    const noneMatch = request.headers["if-none-match"];
    if (noneMatch && noneMatch.split(",").some((t) => t.trim() === etag)) {
      response.writeHead(304, headers).end();
      return;
    }
    const since = request.headers["if-modified-since"];
    if (
      // Rewritten HTML: Last-Modified is the template's, not the
      // version's — an IMS 304 after a CACHE_VERSION bump would
      // strand the old asset URLs. ETag (above) covers HTML.
      !htmlBody &&
      !noneMatch &&
      since &&
      Date.parse(since) >= Math.floor(info.mtimeMs / 1000) * 1000
    ) {
      response.writeHead(304, headers).end();
      return;
    }
    const mediaType = type.split(";")[0];
    const bodySize = htmlBody ? htmlBody.length : info.size;
    const acceptsGzip =
      compressible.has(mediaType) &&
      bodySize > GZIP_MIN_BYTES &&
      (request.headers["accept-encoding"] ?? "").includes("gzip");
    if (acceptsGzip) headers["Vary"] = "Accept-Encoding";
    if (request.method === "HEAD") {
      if (acceptsGzip) {
        // HEAD must report the size GET would return, so compress
        // the body even though it is discarded.
        const body = gzipSync(htmlBody ?? (await readFile(file)));
        headers["Content-Encoding"] = "gzip";
        headers["Content-Length"] = body.length;
      } else {
        headers["Content-Length"] = bodySize;
      }
      response.writeHead(200, headers).end();
      return;
    }
    if (acceptsGzip) {
      const body = gzipSync(htmlBody ?? (await readFile(file)));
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
  } catch {
    // stat() throws for a missing file — that is the normal 404 path.
    await sendNotFound(response, request.method);
  }
}).listen(port, "127.0.0.1", () =>
  console.log(`Nook is live at http://localhost:${port}`),
);
