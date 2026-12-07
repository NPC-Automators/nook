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

async function proxyApi(request, response, target) {
  // Forward any method + body to the backend and return its response.
  // Hop-by-hop headers are stripped; Authorization passes through (JWT
  // auth lives on the backend). Bodies are buffered (API payloads and
  // uploads are small — 5 MB max server-side).
  let body;
  if (!["GET", "HEAD"].includes(request.method)) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    body = Buffer.concat(chunks);
  }
  let upstream;
  try {
    const headers = { ...request.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["content-length"];
    // FX4 (full scan 2026-12-06, P0-2): forward the real client IP
    // so the backend's per-IP rate limits are per-user, not one
    // shared 127.0.0.1 bucket. The incoming chain (set by Pinggy,
    // whose first entry is the real client) is preserved and the
    // TCP peer appended, per X-Forwarded-For convention. The backend
    // trusts XFF only from this loopback proxy (see main.rs
    // trusted_proxy_ip), so a client-sent XFF never reaches it
    // unvetted — the peer appended here is always last.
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
  for (const name of [
    "retry-after",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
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
    const info = await stat(page);
    response.writeHead(404, {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": info.size,
      "Cache-Control": "no-cache",
    });
    if (method === "HEAD") response.end();
    else
      createReadStream(page)
        .on("error", () => response.destroy())
        .pipe(response);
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
    const file = resolve(root, "." + (path === "/" ? "/index.html" : path));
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
    const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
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
      !noneMatch &&
      since &&
      Date.parse(since) >= Math.floor(info.mtimeMs / 1000) * 1000
    ) {
      response.writeHead(304, headers).end();
      return;
    }
    const mediaType = type.split(";")[0];
    const acceptsGzip =
      compressible.has(mediaType) &&
      info.size > GZIP_MIN_BYTES &&
      (request.headers["accept-encoding"] ?? "").includes("gzip");
    if (acceptsGzip) headers["Vary"] = "Accept-Encoding";
    if (request.method === "HEAD") {
      if (acceptsGzip) {
        // HEAD must report the size GET would return, so compress
        // the body even though it is discarded.
        const body = gzipSync(await readFile(file));
        headers["Content-Encoding"] = "gzip";
        headers["Content-Length"] = body.length;
      } else {
        headers["Content-Length"] = info.size;
      }
      response.writeHead(200, headers).end();
      return;
    }
    if (acceptsGzip) {
      const body = gzipSync(await readFile(file));
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = body.length;
      response.writeHead(200, headers).end(body);
      return;
    }
    headers["Content-Length"] = info.size;
    response.writeHead(200, headers);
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
