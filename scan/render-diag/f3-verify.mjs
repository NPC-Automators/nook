// F3 VERIFY probe (post-fix): items 1-7, real Chromium against local :3000.
// Fresh buyer via real API; no seeded products (uses live catalog items).
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = { pageErrors: [] };
const stamp = Date.now().toString(36);
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e"; // Gold and Black Zip-Around Wallet, stock 5, no per-shopper cap

const regRes = await fetch(`${BASE}/api/v1/auth/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: `f3-fix-${stamp}@example.com`, password: "FixPass9!x", name: "F3 Fix" }),
});
const regJson = await regRes.json().catch(() => ({}));
const token = regJson?.data?.token ?? regJson?.token;
console.log("REGISTER", regRes.status, "token:", !!token);
if (!token) process.exit(1);
const auth = { Authorization: `Bearer ${token}` };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const step = async (name, fn) => {
  try { await fn(); console.log("STEP OK:", name); }
  catch (e) { OUT["ERR_" + name] = String(e).split("\n")[0].slice(0, 300); console.log("STEP FAIL:", name, String(e).split("\n")[0].slice(0, 200)); }
};

// ---------- 5: search overflow @390 + 1280 regression ----------
await step("search-overflow", async () => {
  for (const w of [390, 1280]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => OUT.pageErrors.push(`search@${w}: ${String(e).slice(0, 150)}`));
    await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(5000);
    const m = await page.evaluate(() => {
      const doc = document.documentElement;
      const layout = document.querySelector(".search-layout");
      const facets = document.querySelector(".search-facets");
      return {
        scrollW: doc.scrollWidth, innerW: window.innerWidth,
        layoutCols: layout ? getComputedStyle(layout).gridTemplateColumns : null,
        facetsW: facets ? Math.round(facets.getBoundingClientRect().width) : null,
        cards: document.querySelectorAll("#search-grid h3, .rich-card h3").length,
      };
    });
    console.log(`  search@${w}:`, JSON.stringify(m));
    OUT[`search${w}`] = { ...m, pass: m.scrollW <= m.innerW + 1 };
    await page.screenshot({ path: `${DIR}/f3-search-${w}.png` });
    await ctx.close();
  }
});

// ---------- 7: no Dec 4 deadline anywhere in rendered home ----------
await step("no-dec4", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`home: ${String(e).slice(0, 150)}`));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const t = await page.evaluate(() => document.body.innerText);
  OUT.dec4 = {
    hasDec4: /dec 4/i.test(t), hasSaleEnds: /sale ends/i.test(t),
    hasBlackFriday: /black friday/i.test(t),
    heroEndEl: !!document.querySelector("#hero-sale-end"),
    saleTags: [...document.querySelectorAll(".bf-tag")].slice(0, 3).map((el) => el.textContent.trim()),
  };
  console.log("  dec4:", JSON.stringify(OUT.dec4));
  await ctx.close();
});

// ---------- 4: BF modal at most once per browser (localStorage) ----------
await step("bf-modal-once", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => window.scrollTo(0, 900));
  await page.waitForTimeout(1200);
  const first = await page.evaluate(() => ({ open: !!document.querySelector("#bf-modal[open]"), ls: localStorage.getItem("nook-bf-modal") }));
  await page.evaluate(() => { const d = document.querySelector("#bf-modal[open]"); d?.querySelector("button")?.click(); });
  await page.waitForTimeout(400);
  // second tab in the SAME context (shared localStorage, fresh sessionStorage)
  const page2 = await ctx.newPage();
  await page2.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page2.waitForTimeout(3000);
  await page2.evaluate(() => window.scrollTo(0, 900));
  await page2.waitForTimeout(1200);
  const secondTab = await page2.evaluate(() => ({ open: !!document.querySelector("#bf-modal[open]"), ls: localStorage.getItem("nook-bf-modal") }));
  // reload first tab too
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => window.scrollTo(0, 900));
  await page.waitForTimeout(1200);
  const reload = await page.evaluate(() => ({ open: !!document.querySelector("#bf-modal[open]") }));
  console.log("  bf first:", JSON.stringify(first), "secondTab:", JSON.stringify(secondTab), "reload:", JSON.stringify(reload));
  OUT.bfModal = { first, secondTab, reload, pass: first.open === true && secondTab.open === false && reload.open === false };
  await ctx.close();
});

// ---------- 6: broken image -> "Image unavailable" fallback ----------
// Intercept ONE product image request and abort it, then check the card.
await step("img-fallback", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`img: ${String(e).slice(0, 150)}`));
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const firstImg = await page.evaluate(() => {
    const img = document.querySelector(".rich-image img");
    return img ? img.getAttribute("src") : null;
  });
  console.log("  first card img:", firstImg);
  await ctx.close();
  // fresh context with that exact URL aborted (genuinely dead URL simulation)
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page2 = ctx2.newPage();
  const absImg = new URL(firstImg, BASE).href;
  await page2.route(absImg, (route) => route.abort("failed"));
  await page2.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page2.waitForTimeout(4000);
  const res = await page2.evaluate(() => {
    const cards = [...document.querySelectorAll(".rich-card")];
    const fallbackSpans = [...document.querySelectorAll(".rich-card .product-no-image")].map((el) => el.textContent.trim());
    return { cards: cards.length, fallbackSpans: fallbackSpans.slice(0, 5), fallbackCount: fallbackSpans.length };
  });
  console.log("  img fallback:", JSON.stringify(res));
  OUT.imgFallback = { ...res, abortedSrc: absImg, pass: res.fallbackCount >= 1 && res.fallbackSpans[0] === "Image unavailable" };
  await page2.screenshot({ path: `${DIR}/f3-img-fallback-1280.png` });
  await ctx2.close();
});

// ---------- 2+3: rapid cart + clicks, then cap notice ----------
await step("rapid-cart-plus-cap", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => OUT.pageErrors.push(`cart: ${String(e).slice(0, 150)}`));
  await page.addInitScript((t) => localStorage.setItem("nook-token", t), token);
  const addRes = await fetch(`${BASE}/api/v1/cart`, {
    method: "POST", headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ product_id: WALLET, qty: 1 }),
  });
  console.log("  ADD1:", addRes.status);
  await page.goto(`${BASE}/commerce.html?view=cart`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const readQty = () => page.evaluate(() => document.querySelector("[data-cart-qty]")?.value ?? null);
  console.log("  qty before:", await readQty());
  for (let i = 0; i < 8; i++) {
    // re-query each time: paint() re-renders the stepper after every write
    const btn = await page.$('[data-do="cart-inc"]');
    if (!btn) { console.log("  inc button gone at click", i); break; }
    await btn.click().catch((e) => console.log("  click err", i, String(e).slice(0, 80)));
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(3000);
  const inputQty = await readQty();
  const cartJson = await (await fetch(`${BASE}/api/v1/cart`, { headers: auth })).json().catch(() => ({}));
  const line = (cartJson?.data?.stores ?? cartJson?.stores ?? []).flatMap((g) => g.lines ?? []).find((l) => l.product_id === WALLET);
  console.log("  after 8 rapid clicks: input=", inputQty, "server qty=", line?.qty, "stock=", line?.stock);
  OUT.rapid = { inputQty, serverQty: line?.qty ?? null, stock: line?.stock ?? null, pass: line?.qty === 5 };
  // one more + click at the cap -> must show a notice (toast/announce)
  const btn = await page.$('[data-do="cart-inc"]');
  if (btn) await btn.click().catch(() => {});
  await page.waitForTimeout(2500);
  const notice = await page.evaluate(() => {
    const toast = document.querySelector("[role='status'], .toast, .notify, [aria-live]");
    const txt = (document.body.innerText.match(/most available|Only \d+ in stock|Maximum quantity/gi) || []).slice(0, 3);
    return { toastText: toast?.textContent?.trim()?.slice(0, 120) ?? null, matches: txt };
  });
  const afterQty = await (await fetch(`${BASE}/api/v1/cart`, { headers: auth })).json()
    .then((j) => (j?.data?.stores ?? j?.stores ?? []).flatMap((g) => g.lines ?? []).find((l) => l.product_id === WALLET)?.qty)
    .catch(() => null);
  console.log("  cap click: notice=", JSON.stringify(notice), "server qty still=", afterQty);
  OUT.capNotice = { ...notice, serverQtyAfter: afterQty, pass: notice.matches.length > 0 && afterQty === 5 };
  await page.screenshot({ path: `${DIR}/f3-cart-cap-1280.png` });
  await ctx.close();
});

// ---------- 1: inline checkout address places an order ----------
await step("inline-checkout-address", async () => {
  // clear cart first (fresh buyer: only the wallet line from the rapid test)
  await fetch(`${BASE}/api/v1/cart`, { method: "DELETE", headers: auth });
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
  await page.waitForTimeout(5000);
  const hasSavedSelect = await page.evaluate(() => !!document.querySelector("#checkout-address"));
  console.log("  saved-address select present (expect false):", hasSavedSelect);
  // fill ONLY the inline form (no "Add new address", no saved address)
  await page.fill('[data-form="checkout"] [name="recipient"]', "F3 Fix Buyer");
  await page.fill('[data-form="checkout"] [name="phone"]', "01712345678");
  await page.fill('[data-form="checkout"] [name="address"]', "12 Test Road, Dhanmondi");
  await page.selectOption('[data-form="checkout"] [name="state"]', "Dhaka");
  await page.selectOption('[data-form="checkout"] [name="city"]', "Dhaka");
  await page.fill('[data-form="checkout"] [name="zip"]', "1205");
  await page.screenshot({ path: `${DIR}/f3-checkout-filled-1280.png` });
  await page.click('[data-form="checkout"] button.solid[type="submit"], [data-form="checkout"] button.solid');
  await page.waitForTimeout(6000);
  const after = await page.evaluate(() => ({
    url: location.href,
    h1: document.querySelector("h1")?.textContent?.trim() ?? null,
    bodyStart: (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).replace(/\s+/g, " ").slice(0, 500),
  }));
  console.log("  after Place order:", JSON.stringify(after));
  const orders = await (await fetch(`${BASE}/api/v1/orders`, { headers: auth })).json().catch(() => ({}));
  const list = orders?.data?.orders ?? orders?.orders ?? orders?.data ?? [];
  console.log("  orders via API:", JSON.stringify(list).slice(0, 400));
  OUT.inlineCheckout = {
    hasSavedSelect, after, orderCount: Array.isArray(list) ? list.length : null,
    orderNumbers: Array.isArray(list) ? list.map((o) => o.order_number ?? o.id) : [],
    pass: /confirmation/i.test(after.url) && Array.isArray(list) && list.length >= 1,
  };
  await page.screenshot({ path: `${DIR}/f3-checkout-after-1280.png` });
  await ctx.close();
});

await browser.close();
fs.writeFileSync(`${DIR}/f3-verify.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f3-verify.json");
console.log("SUMMARY:", JSON.stringify({
  search390: OUT.search390?.pass, search1280: OUT.search1280?.pass,
  dec4clean: OUT.dec4 && !OUT.dec4.hasDec4 && !OUT.dec4.hasSaleEnds && !OUT.dec4.hasBlackFriday,
  bfModal: OUT.bfModal?.pass, imgFallback: OUT.imgFallback?.pass,
  rapid: OUT.rapid?.pass, capNotice: OUT.capNotice?.pass, inlineCheckout: OUT.inlineCheckout?.pass,
  pageErrors: OUT.pageErrors,
}, null, 1));
