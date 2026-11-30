// F3 BASELINE probe (pre-fix): reproduce items 2, 4, 5 + measure overflow culprits.
import { chromium } from "playwright-core";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = {};
const stamp = Date.now().toString(36);

// fresh buyer via real API
const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `f3-base-${stamp}@example.com`, password: "FixPass9!x", name: "F3 Baseline" }),
});
const regJson = await regRes.json().catch(() => ({}));
const token = regJson?.data?.token ?? regJson?.token;
console.log("REGISTER", regRes.status, "token:", !!token);
if (!token) process.exit(1);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- 5: search overflow @390 ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("SEARCH pageerror:", String(e).slice(0, 150)));
  await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(5000);
  OUT.search390 = await page.evaluate(() => {
    const doc = document.documentElement;
    const wide = [...document.querySelectorAll("body *")]
      .filter((el) => el.getBoundingClientRect().width > 390)
      .slice(0, 12)
      .map((el) => `${el.tagName}.${String(el.className).slice(0, 60)} w=${Math.round(el.getBoundingClientRect().width)}`);
    const layout = document.querySelector(".search-layout");
    const facets = document.querySelector(".search-facets");
    const cs = (el) => el ? { w: Math.round(el.getBoundingClientRect().width), gridCols: getComputedStyle(el).gridTemplateColumns, minW: getComputedStyle(el).minWidth } : null;
    return {
      scrollW: doc.scrollWidth, innerW: window.innerWidth,
      layout: cs(layout), facets: cs(facets),
      facetsTag: facets?.tagName, wide,
      url: location.href,
    };
  });
  console.log("SEARCH390:", JSON.stringify(OUT.search390, null, 1));
  await ctx.close();
}

// ---------- 4: BF modal on fresh home load ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => window.scrollTo(0, 900));
  await page.waitForTimeout(1200);
  const first = await page.evaluate(() => ({ open: !!document.querySelector("#bf-modal[open]"), ls: localStorage.getItem("nook-bf-modal"), ss: sessionStorage.getItem("nook-bf-modal") }));
  console.log("BF first load modal open:", JSON.stringify(first));
  // dismiss + reload + scroll again
  await page.evaluate(() => { const d = document.querySelector("#bf-modal[open]"); d?.querySelector("button")?.click(); });
  await page.waitForTimeout(500);
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => window.scrollTo(0, 900));
  await page.waitForTimeout(1200);
  const second = await page.evaluate(() => ({ open: !!document.querySelector("#bf-modal[open]"), ls: localStorage.getItem("nook-bf-modal"), ss: sessionStorage.getItem("nook-bf-modal") }));
  console.log("BF second load modal open:", JSON.stringify(second));
  OUT.bf = { first, second };
  await ctx.close();
}

// ---------- 2: rapid cart + clicks (wallet, stock 5) ----------
{
  const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e";
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("CART pageerror:", String(e).slice(0, 150)));
  await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  // add 1 via API so the cart page has a line at qty 1
  const addRes = await fetch(`${BASE}/api/v1/cart`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ product_id: WALLET, qty: 1 }),
  });
  console.log("ADD1:", addRes.status, (await addRes.text()).slice(0, 200));
  await page.goto(`${BASE}/commerce.html?view=cart`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const before = await page.evaluate(() => {
    const inp = document.querySelector("[data-cart-qty]");
    return { qtyInput: inp?.value ?? null, text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 400) };
  });
  console.log("CART before:", JSON.stringify(before));
  // 8 rapid clicks on cart-inc, 400ms apart (L4-A repro cadence)
  const inc = await page.$('[data-do="cart-inc"]');
  console.log("inc button found:", !!inc);
  if (inc) {
    for (let i = 0; i < 8; i++) { await inc.click().catch((e) => console.log("click err", i, String(e).slice(0, 100))); await page.waitForTimeout(400); }
  }
  await page.waitForTimeout(3000);
  const after = await page.evaluate(() => {
    const inp = document.querySelector("[data-cart-qty]");
    return { qtyInput: inp?.value ?? null };
  });
  const cartRes = await fetch(`${BASE}/api/v1/cart`, { headers: { Authorization: `Bearer ${token}` } });
  const cartJson = await cartRes.json().catch(() => ({}));
  const line = (cartJson?.data?.stores ?? cartJson?.stores ?? []).flatMap((g) => g.lines ?? []).find((l) => l.product_id === WALLET);
  console.log("CART after 8 rapid clicks: input=", after.qtyInput, "server qty=", line?.qty, "stock=", line?.stock);
  OUT.rapid = { before: before.qtyInput, afterInput: after.qtyInput, serverQty: line?.qty ?? null, stock: line?.stock ?? null };
  await page.screenshot({ path: `${DIR}/f3-base-cart-1280.png` });
  await ctx.close();
}

await browser.close();
import fs from "node:fs";
fs.writeFileSync(`${DIR}/f3-baseline.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f3-baseline.json");
