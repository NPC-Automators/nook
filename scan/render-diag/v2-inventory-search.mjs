// V2 Loop 19 — focused re-check of L19-B P3-1: inventory name search for
// "Gold Metal Hair Claw Clip" via the real UI (exact repro of the audit probe).
// Also verifies Adjust works on the searched row. 1280px + 390px.
// Usage: node scan/render-diag/v2-inventory-search.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = `${DIR}/v2-inventory-search.json`;
const results = {};
const ok = (k, v) => { results[k] = v; console.log(`${v === true || (typeof v === "string" && v.startsWith("PASS")) ? "PASS" : "CHECK"} ${k}: ${JSON.stringify(v)}`); };

async function req(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

const PRODUCT = "Gold Metal Hair Claw Clip";
const PRODUCT_ID = "ea11c3ba-f35e-43f2-a7c6-85caf77c2733";

// --- 1. seller login + baseline stock ---------------------------------------
const login = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
if (login.status !== 200) throw new Error("seller login failed: " + login.text);
const tok = login.json.data.token;
ok("seller-login", login.status === 200);

const inv0 = await req("GET", `/api/v1/seller/inventory?q=${encodeURIComponent(PRODUCT)}&per_page=20`, tok);
const baseStock = inv0.json?.items?.[0]?.stock;
ok("api-search-baseline", `total=${inv0.json?.total} stock=${baseStock}`);
if (baseStock === undefined) throw new Error("product not found via API search; cannot proceed");

// --- 2. browser --------------------------------------------------------------
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const errs = [];
async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`PAGEERROR: ${String(e).slice(0, 200)}`));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push(`CONSOLE: ${m.text().slice(0, 200)}`); });
  await page.goto(`${WEB}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), tok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  return { ctx, page };
}
async function inventoryState(page) {
  return await page.evaluate(() => {
    const main = document.querySelector("#suite-main") ?? document.body;
    const rows = [...main.querySelectorAll("table tbody tr")];
    const adjust = [...main.querySelectorAll('button[data-do="seller-stock"]')];
    const names = rows.map((r) => r.innerText.split("\n")[0].trim());
    const heading = main.querySelector("h2")?.innerText ?? "";
    return { heading, rowCount: rows.length, adjustCount: adjust.length, names, hasClip: main.innerText.includes("Gold Metal Hair Claw Clip"), url: location.href };
  });
}
async function waitForInventory(page, needle, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const s = await inventoryState(page);
    if (s.hasClip || /No products|nothing here|no inventory/i.test(await page.evaluate(() => (document.querySelector("#suite-main") ?? document.body).innerText))) return s;
    await page.waitForTimeout(400);
  }
  return await inventoryState(page);
}

// --- 3. 1280px: unfiltered tab ----------------------------------------------
const { ctx: ctx1280, page } = await newPage(1280, 900);
await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
let s = await inventoryState(page);
ok("1280-unfiltered", `rows=${s.rowCount} adjust=${s.adjustCount} url=${s.url}`);
await page.screenshot({ path: `${DIR}/v2-before-inventory-1280.png` });

// --- 4. 1280px: exact-name search via the UI form ---------------------------
await page.fill('form.seller-filters input[name="q"]', PRODUCT);
await page.click('form.seller-filters button[type="submit"]');
await page.waitForTimeout(1500);
s = await waitForInventory(page, PRODUCT);
ok("1280-search-exact", s.hasClip && s.rowCount >= 1 && s.adjustCount >= 1 ? "PASS" : `hasClip=${s.hasClip} rows=${s.rowCount} adjust=${s.adjustCount} names=${JSON.stringify(s.names)} url=${s.url}`);
await page.screenshot({ path: `${DIR}/v2-after-inventory-search-1280.png` });

// --- 5. 1280px: Adjust on the searched row ----------------------------------
const adjustBtn = await page.$('button[data-do="seller-stock"]');
if (!adjustBtn) { ok("1280-adjust-open", "FAIL: no Adjust button after search"); }
else {
  await adjustBtn.click();
  await page.waitForTimeout(1200);
  const modalText = await page.evaluate(() => document.body.innerText);
  const modalOpen = modalText.includes("Adjust inventory");
  ok("1280-adjust-modal", modalOpen ? "PASS" : "modal did not open");
  if (modalOpen) {
    const input = await page.$('form[data-form="seller-stock"] input[name="units"]');
    const cur = await input.inputValue();
    const next = Number(cur) + 1;
    await input.fill(String(next));
    await page.click('form[data-form="seller-stock"] button[type="submit"], form[data-form="seller-stock"] button.solid');
    await page.waitForTimeout(2500);
    const inv1 = await req("GET", `/api/v1/seller/inventory?q=${encodeURIComponent(PRODUCT)}&per_page=20`, tok);
    ok("1280-adjust-save", inv1.json?.items?.[0]?.stock === next ? `PASS stock ${cur}->${next}` : `stock=${inv1.json?.items?.[0]?.stock} expected=${next}`);
    // restore via API PATCH (real API, no DB writes)
    const back = await req("PATCH", `/api/v1/seller/inventory/${PRODUCT_ID}`, tok, { stock: baseStock });
    const inv2 = await req("GET", `/api/v1/seller/inventory?q=${encodeURIComponent(PRODUCT)}&per_page=20`, tok);
    ok("1280-adjust-restore", inv2.json?.items?.[0]?.stock === baseStock ? `PASS restored ${baseStock}` : `stock=${inv2.json?.items?.[0]?.stock} patchStatus=${back.status}`);
  }
}

// --- 6. 1280px: partial search "Claw Clip" -----------------------------------
await page.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
await page.fill('form.seller-filters input[name="q"]', "Claw Clip");
await page.click('form.seller-filters button[type="submit"]');
await page.waitForTimeout(1500);
s = await waitForInventory(page, PRODUCT);
ok("1280-search-partial", s.hasClip ? `PASS rows=${s.rowCount} adjust=${s.adjustCount}` : `hasClip=false rows=${s.rowCount} names=${JSON.stringify(s.names)}`);
await ctx1280.close();

// --- 7. 390px: exact-name search ---------------------------------------------
const { ctx: ctx390, page: page390 } = await newPage(390, 844);
await page390.goto(`${WEB}/commerce.html?view=seller&tab=inventory`, { waitUntil: "domcontentloaded" });
await page390.waitForTimeout(4000);
await page390.fill('form.seller-filters input[name="q"]', PRODUCT);
await page390.click('form.seller-filters button[type="submit"]');
await page390.waitForTimeout(1500);
s = await waitForInventory(page390, PRODUCT);
ok("390-search-exact", s.hasClip && s.adjustCount >= 1 ? `PASS rows=${s.rowCount} adjust=${s.adjustCount}` : `hasClip=${s.hasClip} rows=${s.rowCount} adjust=${s.adjustCount} names=${JSON.stringify(s.names)}`);
await page390.screenshot({ path: `${DIR}/v2-after-inventory-search-390.png` });
await ctx390.close();

await browser.close();
ok("page-errors", errs.length === 0 ? "PASS (0)" : errs);
fs.writeFileSync(OUT, JSON.stringify({ product: PRODUCT, baseStock, results, errs }, null, 2));
console.log("wrote", OUT);
