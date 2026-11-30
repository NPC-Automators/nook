// L4-A image sweep: every distinct product image URL in the catalog, status-checked server-side.
// (Chromium in this VM cannot load HF images — egress proxy — so curl/fetch is the ground truth here.)
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const urls = new Map(); // url -> {products: [names]}

let page = 1;
for (;;) {
  const j = await (await fetch(`${BASE}/api/v1/products?limit=100&page=${page}`)).json();
  for (const it of j.items ?? []) {
    if (it.image_path) {
      const e = urls.get(it.image_path) ?? { products: [] };
      if (e.products.length < 3) e.products.push(it.name);
      urls.set(it.image_path, e);
    }
  }
  if (page >= (j.total_pages ?? 1)) break;
  page++;
}
console.log("products scanned, distinct image URLs:", urls.size);

// also pull galleries for a 60-product sample (detail endpoint may carry extra images)
const all = [...urls.keys()];
const sample = all.slice(0, 60);
const detExtra = new Set();
for (const u of sample) { /* image urls are not ids; skip */ }
// instead: fetch detail for first 60 products by id
const ids = [];
{
  const j = await (await fetch(`${BASE}/api/v1/products?limit=60&page=1`)).json();
  for (const it of j.items ?? []) ids.push(it.id);
}
for (const id of ids) {
  try {
    const d = await (await fetch(`${BASE}/api/v1/products/${id}`)).json();
    const obj = d?.data ?? d;
    const imgs = obj?.images ?? obj?.gallery ?? [];
    for (const im of imgs) {
      const s = typeof im === "string" ? im : im?.url ?? im?.path ?? null;
      if (s && !urls.has(s)) { urls.set(s, { products: ["(gallery)"] }); detExtra.add(s); }
    }
  } catch {}
}
console.log("after gallery sample, distinct URLs:", urls.size, "gallery extras:", detExtra.size);

async function check(u, tries = 0) {
  const abs = u.startsWith("http") ? u : BASE + u;
  try {
    const r = await fetch(abs, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(20000) });
    if (r.status === 405 || r.status === 400) {
      const r2 = await fetch(abs, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(20000) });
      return r2.status;
    }
    return r.status;
  } catch (e) {
    if (tries < 1) {
      try {
        const r = await fetch(abs, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(25000) });
        return r.status;
      } catch (e2) { return "ERR " + String(e2).slice(0, 80); }
    }
    return "ERR " + String(e).slice(0, 80);
  }
}

const entries = [...urls.entries()];
const bad = [];
const byHost = {};
let done = 0;
const CONC = 8;
for (let i = 0; i < entries.length; i += CONC) {
  const chunk = entries.slice(i, i + CONC);
  const res = await Promise.all(chunk.map(async ([u, meta]) => [u, meta, await check(u)]));
  for (const [u, meta, st] of res) {
    done++;
    const host = u.startsWith("http") ? new URL(u).hostname : "local";
    byHost[host] = byHost[host] ?? { ok: 0, bad: 0 };
    if (st === 200 || st === 304) byHost[host].ok++;
    else { byHost[host].bad++; bad.push({ url: u.slice(0, 160), status: st, products: meta.products }); }
  }
  if (done % 160 === 0) console.log(`  ${done}/${entries.length} checked, bad so far: ${bad.length}`);
}
console.log("DONE. total:", entries.length, "bad:", bad.length);
console.log("by host:", JSON.stringify(byHost));
console.log("BAD LIST:", JSON.stringify(bad.slice(0, 60), null, 1));
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l4a-image-sweep.json", JSON.stringify({ total: entries.length, badCount: bad.length, byHost, bad }, null, 1));
