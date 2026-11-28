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
// Versioned-looking static assets (css/js/fonts/images) may be cached
// for an hour — ETag + must-revalidate keep them fresh after that.
function cacheControl(type) {
  return type.startsWith("text/html") ||
    type.startsWith("application/xml") ||
    type.startsWith("text/plain")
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
    const path = decodeURIComponent(
      new URL(request.url, "http://localhost").pathname,
    );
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
