// Nook Market — end-to-end smoke harness for the frontend -> backend rewire.
// W7. READ-ONLY against the app code; this script only talks to the LOCAL
// servers (frontend 3000 / backend 3001) over HTTP and runs read-only
// sqlite3 queries against the DB file to cross-check what the API created.
//
// Run:  node scripts/smoke-rewire.mjs
// Exit: 0 only when every step PASSES. A step that cannot run because an
// earlier step failed is SKIPPED (counts as not-pass, exit 1) with the
// blocking reason recorded, so a failure upstream never masquerades as a
// pass downstream.
//
// The DB under test is EMPTY by design (user order 2026-11-28: remove all
// demo data, site starts empty for real testing). The script therefore:
//   - expects GET /api/v1/products to return total 0 before any test data
//     is created, and
//   - runs the user's headline scenario: a seller registers and posts
//     exactly ONE product (image via the image-URL field — the dedicated
//     upload endpoint is pending W8, see the report), then verifies via
//     the API that exactly one product exists and is visible in list /
//     search / detail.
// Every run uses fresh unique e-mails, so re-runs are clean.

import { execFileSync } from "node:child_process";

// Scan 2026-12-18 (Ops): defaults used to point at the LIVE
// backend (:3001) and live DB file, and this harness WRITES
// (registers a seller, posts a product). Default to an isolated
// test backend/DB; pointing at live ports/paths requires the
// explicit NOOK_ALLOW_LIVE=1 opt-in.
const BASE = process.env.NOOK_API_BASE ?? "http://127.0.0.1:3101";
const DB_PATH = process.env.NOOK_DB_PATH ?? "/tmp/nook-smoke-test.db";
if (process.env.NOOK_ALLOW_LIVE !== "1") {
  const liveBase = /:(3000|3001)(\/|$)/.test(BASE);
  const liveDb =
    DB_PATH.includes("nook-live-runtime") ||
    DB_PATH.endsWith("backend/nook.db");
  if (liveBase || liveDb) {
    console.error(
      `Refusing to run smoke harness against live target (BASE=${BASE}, DB=${DB_PATH}). ` +
        "Start an isolated backend (e.g. :3101 with a temp DB) or set NOOK_ALLOW_LIVE=1 explicitly.",
    );
    process.exit(2);
  }
}

const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const BUYER_EMAIL = `smoke-buyer-${RUN}@nook.test`;
const SELLER_EMAIL = `smoke-seller-${RUN}@nook.test`;
const PASSWORD = "SmokePass123";
const PRODUCT_NAME = `Smoke Test Product ${RUN}`;
const PRODUCT_IMAGE_URL = "https://example.com/smoke-product.jpg";

const results = []; // { step, status: PASS|FAIL|SKIP, detail }
let failures = 0;
let skips = 0;

function record(step, status, detail = "") {
  results.push({ step, status, detail });
  if (status === "FAIL") failures++;
  if (status === "SKIP") skips++;
  const mark = status === "PASS" ? "PASS" : status === "FAIL" ? "FAIL" : "SKIP";
  console.log(`[${mark}] ${step}${detail ? ` — ${detail}` : ""}`);
}

async function req(path, { method = "GET", token = null, body = null, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === null ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function expectStatus(step, got, want, extra = "") {
  if (got === want) {
    record(step, "PASS", extra);
    return true;
  }
  record(step, "FAIL", `expected HTTP ${want}, got ${got}${extra ? ` (${extra})` : ""}`);
  return false;
}

// Read-only cross-check against the real SQLite file. Never writes.
function dbCount(table, where = "") {
  try {
    const out = execFileSync(
      "sqlite3",
      ["-readonly", DB_PATH, `SELECT COUNT(*) FROM ${table} ${where};`],
      { encoding: "utf8", timeout: 10_000 },
    );
    return { ok: true, count: Number.parseInt(out.trim(), 10) };
  } catch (err) {
    return { ok: false, error: String(err.message ?? err).split("\n")[0] };
  }
}

async function waitForBackend() {
  const deadline = Date.now() + 5 * 60 * 1000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  console.log(`Nook rewire smoke — run ${RUN} — base ${BASE}`);
  console.log(`Buyer: ${BUYER_EMAIL} | Seller: ${SELLER_EMAIL}`);

  if (!(await waitForBackend())) {
    record("preflight: backend up", "FAIL", "http://localhost:3001/health did not answer within 5 minutes");
    return finish();
  }
  record("preflight: backend up", "PASS", "GET /health -> 200");

  // ---- 1. Buyer auth: register -> login -> me ---------------------------
  let buyerToken = null;
  {
    const r = await req("/api/v1/auth/register", {
      method: "POST",
      body: { email: BUYER_EMAIL, password: PASSWORD, name: "Smoke Buyer", phone: "01712345678" },
    });
    const token = r.json?.data?.token;
    if (expectStatus("1a register buyer -> 201 + token", r.status, 201, token ? "token present" : "NO token in response")) {
      buyerToken = token;
    }
  }
  if (buyerToken) {
    const r = await req("/api/v1/auth/login", {
      method: "POST",
      body: { email: BUYER_EMAIL, password: PASSWORD },
    });
    const token = r.json?.data?.token;
    if (expectStatus("1b login buyer -> token", r.status, 200, token ? "token present" : "NO token in response")) {
      buyerToken = token;
    }
    const me = await req("/api/v1/auth/me", { token: buyerToken });
    const ok =
      me.status === 200 && me.json?.data?.email === BUYER_EMAIL.toLowerCase();
    record(
      "1c GET /auth/me -> 200, own email",
      ok ? "PASS" : "FAIL",
      ok ? `email=${me.json.data.email}` : `status=${me.status} body=${JSON.stringify(me.json)?.slice(0, 200)}`,
    );
    if (!ok) failures++;
  } else {
    record("1b login buyer -> token", "SKIP", "no buyer token from register");
    record("1c GET /auth/me -> 200, own email", "SKIP", "no buyer token from register");
  }

  // ---- 2. Empty catalogue (user order: site starts EMPTY) ---------------
  {
    const r = await req("/api/v1/products?per_page=1");
    const total = r.json?.total;
    record(
      "2a GET /products -> total 0 (empty catalogue)",
      r.status === 200 && total === 0 ? "PASS" : "FAIL",
      `status=${r.status} total=${total}`,
    );
    if (!(r.status === 200 && total === 0)) failures++;
    const s = await req("/api/v1/products?q=shoe&per_page=5");
    record(
      "2b GET /products?q=shoe -> total 0",
      s.status === 200 && s.json?.total === 0 ? "PASS" : "FAIL",
      `status=${s.status} total=${s.json?.total}`,
    );
    if (!(s.status === 200 && s.json?.total === 0)) failures++;
    const d = await req("/api/v1/departments");
    const depts = Array.isArray(d.json?.data) ? d.json.data : [];
    const subs = depts.reduce((n, dept) => n + (dept.subcategories?.length ?? 0), 0);
    // Taxonomy seed is APPROVED structure (not listings): 46 departments /
    // 256 subcategories, zero products. Updated 2026-11-28 (coordinator).
    const ok = d.status === 200 && depts.length === 46 && subs === 256;
    record(
      "2c GET /departments -> taxonomy seeded (46 depts / 256 subs), still 0 products",
      ok ? "PASS" : "FAIL",
      `status=${d.status} departments=${depts.length} subcategories=${subs}`,
    );
    if (!ok) failures++;
  }

  // ---- 3. Headline: seller registers, posts exactly ONE product --------
  // NOTE: product create requires `category` to be an existing categories
  // row, and the backend has NO category-create endpoint — categories only
  // arrive via the seed. On a truly empty DB this step is expected to 400
  // with "unknown category"; that is a real blocker, recorded verbatim,
  // not papered over. If a department exists (taxonomy seeded), use it.
  let sellerToken = null;
  let productId = null;
  {
    const r = await req("/api/v1/seller/register", {
      method: "POST",
      body: {
        account: { name: "Smoke Seller", email: SELLER_EMAIL, password: PASSWORD, phone: "01712345678" },
        store_type: "marketplace",
        agreement_accepted: true,
        store: { name: `Smoke Store ${RUN}`, slug: `smoke-store-${RUN}`, description: "Smoke test store" },
        payout: { method: "bKash", account: "01712345678" },
      },
    });
    // Per BACKEND.md: seller-register returns 200 (not 201).
    const token = r.json?.data?.token;
    const role = r.json?.data?.user?.role;
    if (
      expectStatus(
        "3a seller register (payout bKash) -> 200 + token, role seller",
        r.status,
        200,
        token ? `role=${role}` : `body=${JSON.stringify(r.json)?.slice(0, 200)}`,
      ) && role === "seller"
    ) {
      sellerToken = token;
    } else if (r.status === 200 && role !== "seller") {
      record("3a seller register role check", "FAIL", `role=${role}, expected seller`);
    }
  }
  if (sellerToken) {
    const d = await req("/api/v1/seller/dashboard", { token: sellerToken });
    record(
      "3b GET /seller/dashboard -> 200",
      d.status === 200 ? "PASS" : "FAIL",
      `status=${d.status} body=${d.status === 200 ? "dashboard aggregates" : JSON.stringify(d.json)?.slice(0, 200)}`,
    );
    if (d.status !== 200) failures++;

    // Pick a category: first live department if any, else the canonical
    // seed id "footwear" (expected to 400 on the empty DB — see note above).
    const depts = await req("/api/v1/departments");
    const deptId = Array.isArray(depts.json?.data) && depts.json.data.length > 0
      ? depts.json.data[0].id
      : "footwear";
    const c = await req("/api/v1/seller/products", {
      method: "POST",
      token: sellerToken,
      body: {
        category: deptId,
        name: PRODUCT_NAME,
        description: "Single smoke-test product posted by the seller test account.",
        price: 1500,
        original: 2000,
        stock: 10,
        brand: "SmokeBrand",
        images: [PRODUCT_IMAGE_URL],
        status: "active",
      },
    });
    const created = c.json?.data;
    if (c.status === 200 || c.status === 201) {
      productId = created?.id;
      record(
        "3c seller posts ONE product (image URL) -> created",
        productId ? "PASS" : "FAIL",
        `status=${c.status} id=${productId ?? "?"} image=${(created?.images ?? created?.image ?? [])[0] ?? JSON.stringify(created)?.slice(0, 160)}`,
      );
      if (!productId) failures++;
    } else {
      record(
        "3c seller posts ONE product (image URL) -> created",
        "FAIL",
        `status=${c.status} body=${JSON.stringify(c.json)?.slice(0, 300)} — category used: ${deptId}. ` +
          `BLOCKER: no category-create endpoint exists and the empty DB has no categories, so no seller can post a product.`,
      );
    }
  } else {
    record("3b GET /seller/dashboard -> 200", "SKIP", "no seller token");
    record("3c seller posts ONE product (image URL) -> created", "SKIP", "no seller token");
  }

  // ---- 3d. Exactly-one verification (list / search / detail) ------------
  if (productId) {
    const list = await req("/api/v1/products?per_page=100");
    record(
      "3d GET /products -> total exactly 1",
      list.status === 200 && list.json?.total === 1 ? "PASS" : "FAIL",
      `status=${list.status} total=${list.json?.total}`,
    );
    if (!(list.status === 200 && list.json?.total === 1)) failures++;
    const q = encodeURIComponent("Smoke Test Product");
    const s = await req(`/api/v1/products?q=${q}`);
    const found = Array.isArray(s.json?.items) && s.json.items.some((p) => p.id === productId);
    record(
      "3e search finds the one product",
      s.status === 200 && found ? "PASS" : "FAIL",
      `status=${s.status} total=${s.json?.total} found=${found}`,
    );
    if (!(s.status === 200 && found)) failures++;
    const det = await req(`/api/v1/products/${encodeURIComponent(productId)}`);
    const imgs = det.json?.data?.images ?? det.json?.data?.image_urls ?? [];
    // Images are objects {id, url, position} — compare on .url.
    const imgUrls = imgs.map((i) => (typeof i === "string" ? i : i.url));
    const imgOk = Array.isArray(imgs) && imgUrls.includes(PRODUCT_IMAGE_URL);
    record(
      "3f product detail -> 200, image URL present",
      det.status === 200 && det.json?.data?.name === PRODUCT_NAME && imgOk ? "PASS" : "FAIL",
      `status=${det.status} name=${det.json?.data?.name ?? "?"} images=${JSON.stringify(imgs)}`,
    );
    if (!(det.status === 200 && det.json?.data?.name === PRODUCT_NAME && imgOk)) failures++;

    // 3g. Real image upload via W8's endpoint (user's headline scenario:
    // seller posts a product WITH an image). Added 2026-11-28 (coordinator).
    {
      // 1x1 transparent PNG.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const form = new FormData();
      form.append("image", new Blob([png], { type: "image/png" }), "smoke.png");
      const upRes = await fetch(
        `${BASE}/api/v1/seller/products/${encodeURIComponent(productId)}/images`,
        { method: "POST", headers: { authorization: `Bearer ${sellerToken}` }, body: form },
      );
      let upJson = null;
      try { upJson = await upRes.json(); } catch { upJson = null; }
      const upUrl = upJson?.data?.url;
      const upOk = upRes.status === 201 && typeof upUrl === "string" && upUrl.startsWith("/uploads/");
      record(
        "3g POST /seller/products/:id/images -> 201, /uploads URL",
        upOk ? "PASS" : "FAIL",
        `status=${upRes.status} url=${upUrl ?? JSON.stringify(upJson)?.slice(0, 200)}`,
      );
      if (!upOk) failures++;
      if (upOk) {
        const got = await fetch(`${BASE}${upUrl}`);
        const buf = Buffer.from(await got.arrayBuffer());
        const serveOk = got.status === 200 && buf.equals(png);
        record(
          "3h GET uploaded image -> 200, byte-identical",
          serveOk ? "PASS" : "FAIL",
          `status=${got.status} bytes=${buf.length} identical=${buf.equals(png)}`,
        );
        if (!serveOk) failures++;
        const det2 = await req(`/api/v1/products/${encodeURIComponent(productId)}`);
        const imgs2 = det2.json?.data?.images ?? [];
        const listed = Array.isArray(imgs2) && imgs2.map((i) => (typeof i === "string" ? i : i.url)).includes(upUrl);
        record(
          "3i product detail lists the uploaded image",
          det2.status === 200 && listed ? "PASS" : "FAIL",
          `status=${det2.status} images=${JSON.stringify(imgs2)}`,
        );
        if (!(det2.status === 200 && listed)) failures++;
      } else {
        record("3h GET uploaded image -> 200, byte-identical", "SKIP", "upload failed (3g)");
        record("3i product detail lists the uploaded image", "SKIP", "upload failed (3g)");
      }
    }
  } else {
    record("3d GET /products -> total exactly 1", "SKIP", "no product was created (3c failed)");
    record("3e search finds the one product", "SKIP", "no product was created (3c failed)");
    record("3f product detail -> 200, image URL present", "SKIP", "no product was created (3c failed)");
  }

  // ---- 4. Cart (needs the product) --------------------------------------
  if (buyerToken && productId) {
    const a = await req("/api/v1/cart", {
      method: "POST",
      token: buyerToken,
      body: { product_id: productId, qty: 2 },
    });
    record(
      "4a POST /cart add product -> 200/201",
      a.status === 200 || a.status === 201 ? "PASS" : "FAIL",
      `status=${a.status} body=${JSON.stringify(a.json)?.slice(0, 200)}`,
    );
    if (!(a.status === 200 || a.status === 201)) failures++;
    const g = await req("/api/v1/cart", { token: buyerToken });
    const lines = JSON.stringify(g.json ?? {});
    const shows = lines.includes(productId);
    record(
      "4b GET /cart shows the line",
      g.status === 200 && shows ? "PASS" : "FAIL",
      `status=${g.status} contains_product=${shows}`,
    );
    if (!(g.status === 200 && shows)) failures++;
  } else {
    record("4a POST /cart add product -> 200/201", "SKIP", "no buyer token or no product");
    record("4b GET /cart shows the line", "SKIP", "no buyer token or no product");
  }

  // ---- 5. Address + checkout preview + checkout -------------------------
  let addressId = null;
  let orderId = null;
  let orderNumber = null;
  if (buyerToken && productId) {
    const a = await req("/api/v1/addresses", {
      method: "POST",
      token: buyerToken,
      body: {
        label: "Home",
        recipient: "Smoke Buyer",
        phone: "01712345678",
        address_line: "1 Smoke Street",
        city: "Dhaka",
        // Loop 14 (L14-B P3): the payload used to omit country/state/
        // postal_code, so the saved address was incomplete vs the
        // checkout form (which sends all three). Verify they round-trip.
        country: "Bangladesh",
        state: "Dhaka",
        postal_code: "1212",
        is_default: true,
      },
    });
    const addr = a.json?.data;
    const addrOk = a.status === 201 && addr?.id
      && addr.country === "Bangladesh" && addr.state === "Dhaka" && addr.postal_code === "1212";
    if (addrOk) {
      addressId = addr.id;
      record("5a POST /addresses -> 201, country/state/postal_code saved", "PASS", `id=${addressId}`);
    } else {
      record("5a POST /addresses -> 201, country/state/postal_code saved", "FAIL", `status=${a.status} body=${JSON.stringify(a.json)?.slice(0, 300)}`);
    }

    if (addressId) {
      const p = await req("/api/v1/checkout/preview", {
        method: "POST",
        token: buyerToken,
        body: { address_id: addressId, city: "Dhaka", shipping_method: "standard" },
      });
      const b = p.json?.data;
      const ok = p.status === 200 && b && typeof b.total === "number" && b.placeable === true;
      record(
        "5b POST /checkout/preview -> breakdown, placeable=true",
        ok ? "PASS" : "FAIL",
        `status=${p.status} subtotal=${b?.subtotal} shipping=${b?.shipping_fee} total=${b?.total} placeable=${b?.placeable}`,
      );
      if (!ok) failures++;

      const idem = `smoke-${RUN}`;
      const c = await req("/api/v1/checkout", {
        method: "POST",
        token: buyerToken,
        headers: { "idempotency-key": idem },
        body: { address_id: addressId, phone: "01712345678", shipping_method: "standard", payment_method: "cod" },
      });
      const orders = c.json?.data?.orders;
      if ((c.status === 200 || c.status === 201) && Array.isArray(orders) && orders.length >= 1) {
        orderId = orders[0].id;
        orderNumber = orders[0].order_number ?? orders[0].number ?? orders[0].id;
        record("5c POST /checkout (Idempotency-Key) -> order created", "PASS", `status=${c.status} orders=${orders.length} number=${orderNumber}`);
      } else {
        record("5c POST /checkout (Idempotency-Key) -> order created", "FAIL", `status=${c.status} body=${JSON.stringify(c.json)?.slice(0, 300)}`);
      }

      if (orderId) {
        const g = await req("/api/v1/orders", { token: buyerToken });
        const items = g.json?.items ?? g.json?.data ?? [];
        const seen = Array.isArray(items) && items.some((o) => o.id === orderId);
        record(
          "5d GET /orders contains the order",
          g.status === 200 && seen ? "PASS" : "FAIL",
          `status=${g.status} found=${seen}`,
        );
        if (!(g.status === 200 && seen)) failures++;

        const db = dbCount("orders", `WHERE id = '${orderId.replace(/'/g, "''")}'`);
        if (db.ok) {
          record(
            "5e SQLite DB holds the order (read-only check)",
            db.count === 1 ? "PASS" : "FAIL",
            `orders row count for id=${orderId}: ${db.count}`,
          );
          if (db.count !== 1) failures++;
        } else {
          record("5e SQLite DB holds the order (read-only check)", "FAIL", `sqlite3 CLI failed: ${db.error} — verify via GET /orders only`);
        }
      } else {
        record("5d GET /orders contains the order", "SKIP", "no order created (5c failed)");
        record("5e SQLite DB holds the order (read-only check)", "SKIP", "no order created (5c failed)");
      }
    } else {
      record("5b POST /checkout/preview -> breakdown, placeable=true", "SKIP", "no address (5a failed)");
      record("5c POST /checkout (Idempotency-Key) -> order created", "SKIP", "no address (5a failed)");
      record("5d GET /orders contains the order", "SKIP", "no address (5a failed)");
      record("5e SQLite DB holds the order (read-only check)", "SKIP", "no address (5a failed)");
    }
  } else {
    for (const s of ["5a POST /addresses -> 201, country/state/postal_code saved", "5b POST /checkout/preview -> breakdown, placeable=true", "5c POST /checkout (Idempotency-Key) -> order created", "5d GET /orders contains the order", "5e SQLite DB holds the order (read-only check)"]) {
      record(s, "SKIP", "no buyer token or no product");
    }
  }

  // ---- 6. Coins check-in: 201 first, 409 on repeat ----------------------
  if (buyerToken) {
    const first = await req("/api/v1/coins/check-in", { method: "POST", token: buyerToken, body: {} });
    record(
      "6a POST /coins/check-in first -> 201",
      first.status === 201 ? "PASS" : "FAIL",
      `status=${first.status} balance=${first.json?.data?.balance ?? JSON.stringify(first.json)?.slice(0, 160)}`,
    );
    if (first.status !== 201) failures++;
    const second = await req("/api/v1/coins/check-in", { method: "POST", token: buyerToken, body: {} });
    record(
      "6b POST /coins/check-in repeat -> 409",
      second.status === 409 ? "PASS" : "FAIL",
      `status=${second.status} body=${JSON.stringify(second.json)?.slice(0, 160)}`,
    );
    if (second.status !== 409) failures++;
  } else {
    record("6a POST /coins/check-in first -> 201", "SKIP", "no buyer token");
    record("6b POST /coins/check-in repeat -> 409", "SKIP", "no buyer token");
  }

  // ---- 7. Wishlist: add 201, duplicate 409, remove ----------------------
  if (buyerToken && productId) {
    const a = await req("/api/v1/wishlist", { method: "POST", token: buyerToken, body: { product_id: productId } });
    record(
      "7a POST /wishlist add -> 201",
      a.status === 201 ? "PASS" : "FAIL",
      `status=${a.status} body=${JSON.stringify(a.json)?.slice(0, 160)}`,
    );
    if (a.status !== 201) failures++;
    const dup = await req("/api/v1/wishlist", { method: "POST", token: buyerToken, body: { product_id: productId } });
    record(
      "7b POST /wishlist duplicate -> 409",
      dup.status === 409 ? "PASS" : "FAIL",
      `status=${dup.status} body=${JSON.stringify(dup.json)?.slice(0, 160)}`,
    );
    if (dup.status !== 409) failures++;
    const del = await req(`/api/v1/wishlist/${encodeURIComponent(productId)}`, { method: "DELETE", token: buyerToken });
    record(
      "7c DELETE /wishlist/:id -> 204",
      del.status === 204 ? "PASS" : "FAIL",
      `status=${del.status}`,
    );
    if (del.status !== 204) failures++;
  } else {
    for (const s of ["7a POST /wishlist add -> 201", "7b POST /wishlist duplicate -> 409", "7c DELETE /wishlist/:id -> 204"]) {
      record(s, "SKIP", "no buyer token or no product");
    }
  }

  // ---- 8. Dispute: open 201 + reply --------------------------------------
  if (buyerToken && orderId) {
    const d = await req("/api/v1/disputes", {
      method: "POST",
      token: buyerToken,
      body: { order_id: orderId, type: "not_received", reason: "Smoke test dispute — order has not arrived." },
    });
    const disputeId = d.json?.data?.id;
    if (d.status === 201 && disputeId) {
      record("8a POST /disputes open -> 201", "PASS", `id=${disputeId} status=${d.json.data.status}`);
    } else {
      record("8a POST /disputes open -> 201", "FAIL", `status=${d.status} body=${JSON.stringify(d.json)?.slice(0, 300)}`);
    }
    if (disputeId) {
      const r = await req(`/api/v1/disputes/${encodeURIComponent(disputeId)}/reply`, {
        method: "POST",
        token: buyerToken,
        body: { message: "Smoke test follow-up: still waiting for delivery." },
      });
      record(
        "8b POST /disputes/:id/reply -> 200",
        r.status === 200 ? "PASS" : "FAIL",
        `status=${r.status} body=${JSON.stringify(r.json)?.slice(0, 200)}`,
      );
      if (r.status !== 200) failures++;
    } else {
      record("8b POST /disputes/:id/reply -> 200", "SKIP", "no dispute created (8a failed)");
    }
  } else {
    record("8a POST /disputes open -> 201", "SKIP", "no buyer token or no order");
    record("8b POST /disputes/:id/reply -> 200", "SKIP", "no buyer token or no order");
  }

  return finish();
}

function finish() {
  const passed = results.filter((r) => r.status === "PASS").length;
  console.log(`\nSmoke result: ${passed} PASS, ${failures} FAIL, ${skips} SKIP (of ${results.length} steps)`);
  if (failures > 0 || skips > 0) {
    console.log("OVERALL: NOT GREEN — see FAIL/SKIP lines above.");
    process.exitCode = 1;
  } else {
    console.log("OVERALL: GREEN — all steps passed.");
  }
}

main().catch((err) => {
  console.error("Smoke harness crashed:", err);
  process.exitCode = 1;
});
