// F3 VERIFY-2: re-run the 3 steps that failed on probe bugs / a transient torn read:
// (7) no Dec 4, (6) image fallback, (1) inline checkout address.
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
  body: JSON.stringify({ email: `f3-fix2-${stamp}@example.com`, password: "FixPass9!x", name: "F3 Fix2" }),
});
const token = (await regRes.json())?.data?.token;
console.log("REGISTER", regRes.status, "token:", !!token);
if (!token) process.exit(1);
const auth = { Authorization: `Bearer ${token}` };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const step = async (name, fn) => {
  try { await fn(); console.log("STEP OK:", name); }
  catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); }
};

// ---------- 7: no Dec 4 deadline anywhere in rendered home ----------
await step("no-dec4", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`home: ${String(e).slice(0, 150)}`));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(5000);
  OUT.dec4 = await page.evaluate(() => {
    const t = document.body.innerText;
    return {
      hasDec4: /dec 4/i.test(t), hasSaleEnds: /sale ends/i.test(t),
      hasBlackFriday: /black friday/i.test(t),
      heroEndEl: !!document.querySelector("#hero-sale-end"),
      saleTags: [...document.querySelectorAll(".bf-tag")].slice(0, 3).map((el) => el.textContent.trim()),
      heroText: document.querySelector(".sale-hero")?.innerText?.replace(/\s+/g, " ").slice(0, 200) ?? null,
    };
  });
  OUT.dec4.pass = !OUT.dec4.hasDec4 && !OUT.dec4.hasSaleEnds && !OUT.dec4.hasBlackFriday && !OUT.dec4.heroEndEl;
  console.log("  dec4:", JSON.stringify(OUT.dec4));
  await page.screenshot({ path: `${DIR}/f3-home-nodec4-1280.png` });
  await ctx.close();
});

// ---------- 6: broken image -> "Image unavailable" fallback ----------
await step("img-fallback", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`img: ${String(e).slice(0, 150)}`));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(".rich-card img, .rich-image img", { timeout: 25000 });
  await page.waitForTimeout(1500);
  const firstImg = await page.evaluate(() => {
    const img = document.querySelector(".rich-card img, .rich-image img");
    return img ? img.getAttribute("src") : null;
  });
  console.log("  first card img:", firstImg);
  if (!firstImg) throw new Error("no product img found on home");
  await ctx.close();
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => OUT.pageErrors.push(`img2: ${String(e).slice(0, 150)}`));
  const absImg = new URL(firstImg, BASE).href;
  await page2.route(absImg, (route) => route.abort("failed"));
  await page2.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page2.waitForSelector(".rich-card", { timeout: 25000 });
  await page2.waitForTimeout(2500);
  const res = await page2.evaluate(() => {
    const fallbackSpans = [...document.querySelectorAll(".rich-card .product-no-image")].map((el) => el.textContent.trim());
    const imgs = [...document.querySelectorAll(".rich-card img")].map((i) => ({ src: (i.getAttribute("src") || "").slice(0, 80), ok: i.complete && i.naturalWidth > 0 }));
    return { cards: document.querySelectorAll(".rich-card").length, fallbackSpans: fallbackSpans.slice(0, 5), fallbackCount: fallbackSpans.length, brokenImgs: imgs.filter((i) => !i.ok).slice(0, 3) };
  });
  console.log("  img fallback:", JSON.stringify(res));
  OUT.imgFallback = { ...res, abortedSrc: absImg, pass: res.fallbackCount >= 1 && res.fallbackSpans[0] === "Image unavailable" };
  await page2.screenshot({ path: `${DIR}/f3-img-fallback-1280.png` });
  await ctx2.close();
});

// ---------- 1: inline checkout address places an order ----------
await step("inline-checkout-address", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`checkout: ${String(e).slice(0, 150)}`));
  await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  const addRes = await fetch(`${BASE}/api/v1/cart`, {
    method: "POST", headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ product_id: WALLET, qty: 1 }),
  });
  console.log("  ADD1:", addRes.status);
  await page.goto(`${BASE}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector('[data-form="checkout"] [name="recipient"]', { timeout: 25000 });
  await page.waitForTimeout(3000);
  const hasSavedSelect = await page.evaluate(() => !!document.querySelector("#checkout-address"));
  console.log("  saved-address select present (expect false):", hasSavedSelect);
  await page.fill('[data-form="checkout"] [name="recipient"]', "F3 Fix Buyer");
  await page.fill('[data-form="checkout"] [name="phone"]', "01712345678");
  await page.fill('[data-form="checkout"] [name="address"]', "12 Test Road, Dhanmondi");
  await page.selectOption('[data-form="checkout"] [name="state"]', "Dhaka");
  await page.selectOption('[data-form="checkout"] [name="city"]', "Dhaka");
  await page.fill('[data-form="checkout"] [name="zip"]', "1205");
  await page.screenshot({ path: `${DIR}/f3-checkout-filled-1280.png` });
  await page.click('[data-form="checkout"] button.solid');
  await page.waitForTimeout(6000);
  const after = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? null,
    bodyStart: (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).replace(/\s+/g, " ").slice(0, 400),
  }));
  console.log("  after Place order:", JSON.stringify(after));
  const orders = await (await fetch(`${BASE}/api/v1/orders`, { headers: auth })).json().catch(() => ({}));
  const list = orders?.data?.orders ?? orders?.orders ?? orders?.data ?? [];
  const addrs = await (await fetch(`${BASE}/api/v1/addresses`, { headers: auth })).json().catch(() => ({}));
  console.log("  orders:", JSON.stringify(list).slice(0, 300));
  console.log("  saved addresses now:", JSON.stringify(addrs).slice(0, 300));
  OUT.inlineCheckout = {
    hasSavedSelect, after,
    orderCount: Array.isArray(list) ? list.length : null,
    orderNumbers: Array.isArray(list) ? list.map((o) => o.order_number ?? o.id) : [],
    pass: /confirmation/i.test(after.url) && Array.isArray(list) && list.length >= 1,
  };
  await page.screenshot({ path: `${DIR}/f3-checkout-after-1280.png` });
  await ctx.close();
});

await browser.close();
fs.writeFileSync(`${DIR}/f3-verify2.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f3-verify2.json");
console.log("SUMMARY:", JSON.stringify({ dec4: OUT.dec4?.pass, imgFallback: OUT.imgFallback?.pass, inlineCheckout: OUT.inlineCheckout?.pass, pageErrors: OUT.pageErrors }, null, 1));
