// F3 VERIFY-4 (final): (6) controlled image fallback with SW blocked;
// (1) inline-checkout order confirmed via API with the correct list shape.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = { pageErrors: [] };
const stamp = Date.now().toString(36);
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e";

const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `f3-fix4-${stamp}@example.com`, password: "FixPass9!x", name: "F3 Fix4" }),
});
const token = (await regRes.json())?.data?.token;
console.log("REGISTER", regRes.status, "token:", !!token);
if (!token) process.exit(1);
const auth = { Authorization: `Bearer ${token}` };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- 6: controlled fallback, SW blocked ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`img: ${String(e).slice(0, 150)}`));
  await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(".rich-card img", { timeout: 25000 });
  await page.waitForTimeout(1500);
  const goodSrc = await page.evaluate(() => {
    const good = [...document.querySelectorAll(".rich-card img")].find((i) => i.complete && i.naturalWidth > 0);
    return good?.getAttribute("src") ?? null;
  });
  console.log("  control good img:", goodSrc);
  await ctx.close();
  const abs = new URL(goodSrc, BASE).href;
  const live = await fetch(abs).then((r) => r.status).catch(() => "err");
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  const page2 = await ctx2.newPage();
  await page2.route(abs, (route) => route.abort("failed"));
  await page2.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page2.waitForSelector(".rich-card", { timeout: 25000 });
  await page2.waitForTimeout(3000);
  const res = await page2.evaluate((src) => ({
    cards: document.querySelectorAll(".rich-card").length,
    fallbackCount: document.querySelectorAll(".rich-card .product-no-image").length,
    fallbackTexts: [...document.querySelectorAll(".rich-card .product-no-image")].slice(0, 3).map((el) => el.textContent.trim()),
    deadImgLeft: [...document.querySelectorAll(".rich-card img")].some((i) => i.getAttribute("src") === src),
  }), goodSrc);
  console.log("  aborted (live status " + live + "):", JSON.stringify(res));
  OUT.imgFallback = { ...res, abortedSrc: abs, liveStatus: live, pass: res.fallbackCount >= 1 && res.fallbackTexts[0] === "Image unavailable" && !res.deadImgLeft };
  await page2.screenshot({ path: `${DIR}/f3-img-fallback-search-1280.png` });
  await ctx2.close();
}

// ---------- 1: inline checkout, order confirmed via API ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`checkout: ${String(e).slice(0, 150)}`));
  await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  await fetch(`${BASE}/api/v1/cart`, {
    method: "POST", headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ product_id: WALLET, qty: 1 }),
  });
  await page.goto(`${BASE}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector('[data-form="checkout"] [name="recipient"]', { timeout: 25000 });
  await page.waitForTimeout(3000);
  const hasSavedSelect = await page.evaluate(() => !!document.querySelector("#checkout-address"));
  await page.fill('[data-form="checkout"] [name="recipient"]', "F3 Fix Buyer");
  await page.fill('[data-form="checkout"] [name="phone"]', "01712345678");
  await page.fill('[data-form="checkout"] [name="address"]', "12 Test Road, Dhanmondi");
  await page.selectOption('[data-form="checkout"] [name="state"]', "Dhaka");
  await page.selectOption('[data-form="checkout"] [name="city"]', "Dhaka");
  await page.fill('[data-form="checkout"] [name="zip"]', "1205");
  await page.click('[data-form="checkout"] button.solid');
  await page.waitForTimeout(6000);
  const after = await page.evaluate(() => ({ url: location.href, h1: document.querySelector("h1")?.textContent?.trim() ?? null }));
  const orderNo = new URL(after.url).searchParams.get("placed");
  const ordersJson = await (await fetch(`${BASE}/api/v1/orders`, { headers: auth })).json().catch(() => ({}));
  const items = ordersJson?.items ?? [];
  console.log("  after Place order:", JSON.stringify(after), "placed param:", orderNo);
  console.log("  GET /orders items:", JSON.stringify(items.map((o) => ({ n: o.order_number, status: o.status, total: o.total }))));
  OUT.inlineCheckout = {
    hasSavedSelect, after, orderNo,
    apiHasOrder: items.some((o) => o.order_number === orderNo),
    pass: /confirmation/i.test(after.url) && !!orderNo && items.some((o) => o.order_number === orderNo),
  };
  await page.screenshot({ path: `${DIR}/f3-checkout-after-1280.png` });
  await ctx.close();
}

await browser.close();
fs.writeFileSync(`${DIR}/f3-verify4.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f3-verify4.json");
console.log("SUMMARY:", JSON.stringify({ imgFallback: OUT.imgFallback?.pass, inlineCheckout: OUT.inlineCheckout?.pass, pageErrors: OUT.pageErrors }));
