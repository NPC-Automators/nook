// U1 Loop 18 baseline (BEFORE fixes): capture current state of all 10 items.
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd"; // Spykar sweater, 50% off
const ORDER_ID = "1ffc6eed-a559-44f5-887e-7f3ef0869d22"; // esc buyer NK-20261130-0022
const results = {};
const errs = [];
async function login(email, pw) {
  const r = await fetch(`${API}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pw }) });
  return (await r.json()).data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (tok, lang, w = 1280, h = 900) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript(({ t, l }) => {
    if (t) localStorage.setItem("nook-token", t);
    if (l) localStorage.setItem("nook-market-store-language", l);
  }, { t: tok, l: lang });
  return ctx;
};
const txt = async (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText ?? null, sel);

// --- F-1: truly logged out, bn, cart page (fresh ctx, no token) ---
for (const w of [1280, 390]) {
  const ctx = await newCtx(null, "bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F1-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  results[`F1-cart-bn-${w}`] = await txt(page, "#suite-main");
  await page.screenshot({ path: `${OUT}/u1-before-f1-cart-bn-${w}.png` });
  await ctx.close();
}

// --- F-2: bn department landing prime ---
for (const w of [1280, 390]) {
  const ctx = await newCtx(null, "bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F2-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=department&id=prime`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`F2-dept-bn-${w}`] = await page.evaluate(() => ({
    h1: document.querySelector(".landing-banner h1")?.innerText ?? null,
    crumb: document.querySelector(".crumb")?.innerText ?? null,
    tiles: [...document.querySelectorAll(".landing-tile span:last-child")].map((x) => x.innerText),
    moreWays: document.querySelector(".more-ways h2")?.innerText ?? null,
    forYou: document.querySelector(".for-you-pill")?.innerText ?? null,
  }));
  await page.screenshot({ path: `${OUT}/u1-before-f2-dept-bn-${w}.png` });
  await ctx.close();
}

// --- buyer ctx (esc-test-buyer) ---
const buyerTok = await login("esc-test-buyer@nook.demo", "EscTest-2026!");
// F-3 + invoice modal (bn, 1280)
{
  const ctx = await newCtx(buyerTok, "bn", 1280, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F3: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=order&id=${ORDER_ID}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results["F3-timeline-bn"] = await txt(page, ".order-timeline");
  await page.screenshot({ path: `${OUT}/u1-before-f3-order-bn-1280.png` });
  // invoice modal
  const invBtn = await page.$('[data-do="invoice"]');
  results["invoice-btn-present"] = !!invBtn;
  if (invBtn) {
    await invBtn.click();
    await page.waitForTimeout(2500);
    results["invoice-modal-bn"] = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? null);
    await page.screenshot({ path: `${OUT}/u1-before-invoice-bn-1280.png` });
  }
  await ctx.close();
}
// F-7: orders page date filter (bn, 1280 + 390)
for (const w of [1280, 390]) {
  const ctx = await newCtx(buyerTok, "bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F7-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=orders`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`F7-orders-${w}`] = await page.evaluate(() => ({
    hasFrom: !!document.querySelector("#orders-from"),
    hasTo: !!document.querySelector("#orders-to"),
    fromLabel: document.querySelector('label[for="orders-from"]')?.innerText ?? null,
    toLabel: document.querySelector('label[for="orders-to"]')?.innerText ?? null,
    rows: document.querySelectorAll(".stack article").length,
  }));
  // apply a date range that excludes the 2026-11-30 order -> expect 0 rows / "No orders"
  await page.fill("#orders-from", "2026-11-01");
  await page.fill("#orders-to", "2026-11-15");
  await page.click('.orders-search button[type="submit"]');
  await page.waitForTimeout(4000);
  results[`F7-filtered-${w}`] = await page.evaluate(() => ({
    url: location.search,
    rows: document.querySelectorAll(".stack article").length,
    emptyText: document.querySelector(".empty-orders")?.innerText?.slice(0, 120) ?? null,
  }));
  await page.screenshot({ path: `${OUT}/u1-before-f7-orders-bn-${w}.png` });
  await ctx.close();
}
// F-5 / P3-3 / P3-4: PDP (en, 1280 + 390)
for (const w of [1280, 390]) {
  const ctx = await newCtx(null, "en", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`PDP-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=product&id=${PDP}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`PDP-${w}`] = await page.evaluate(() => {
    const h1 = document.querySelector(".pdp-info h1");
    const price = document.querySelector(".pdp-price .money");
    const buyNow = document.querySelector('.buy-box [data-do="buy-now"]');
    const cs = (el, p) => el ? getComputedStyle(el)[p] : null;
    const shipFee = document.querySelector("#pdp-ship-fee");
    return {
      titlePx: cs(h1, "fontSize"),
      pricePx: cs(price, "fontSize"),
      priceColor: cs(price, "color"),
      buyNowBg: cs(buyNow, "backgroundColor"),
      skuLine: document.querySelector(".review-link")?.innerText ?? null,
      shipFeeText: shipFee?.innerText ?? null,
      shipFeeHeight: shipFee?.getBoundingClientRect().height ?? null,
      shipFeeScrollW: shipFee?.scrollWidth ?? null,
      shipFeeClientW: shipFee?.clientWidth ?? null,
    };
  });
  await page.screenshot({ path: `${OUT}/u1-before-pdp-en-${w}.png` });
  await ctx.close();
}
// P3-2: checkout promo remove keeps code in input (buyer, en, 1280)
try {
  const ctx = await newCtx(buyerTok, "en", 1280, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`P32: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=product&id=${PDP}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const addBtn = await page.$('[data-do="add-detail"]');
  if (addBtn) { await addBtn.click(); await page.waitForTimeout(2000); }
  await page.goto(`${B}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const promo = await page.$('[data-form="coupon"] input[name="code"]');
  results["P32-promo-present"] = !!promo;
  if (promo) {
    await page.click("details.promo-collapse summary");
    await page.waitForTimeout(500);
    await page.fill('[data-form="coupon"] input[name="code"]', "NOOKBF370");
    await page.click('[data-form="coupon"] button[type="submit"], [data-form="coupon"] button.quiet');
    await page.waitForTimeout(3000);
    results["P32-after-apply"] = await page.evaluate(() => ({
      status: document.querySelector("#coupon-status")?.innerText ?? null,
      input: document.querySelector('[data-form="coupon"] input[name="code"]')?.value ?? null,
      applied: document.querySelector("#applied-coupons")?.innerText ?? null,
    }));
    const rm = await page.$('[data-do="remove-coupon"]');
    if (rm) {
      await rm.click();
      await page.waitForTimeout(2500);
      results["P32-after-remove"] = await page.evaluate(() => ({
        status: document.querySelector("#coupon-status")?.innerText ?? null,
        input: document.querySelector('[data-form="coupon"] input[name="code"]')?.value ?? null,
        applied: document.querySelector("#applied-coupons")?.innerText ?? null,
      }));
      await page.screenshot({ path: `${OUT}/u1-before-p32-checkout-1280.png` });
    } else results["P32-after-remove"] = "no remove button";
  }
  await ctx.close();
} catch (e) { results["P32-error"] = String(e).split("\n")[0].slice(0, 200); }
console.log(JSON.stringify(results, null, 1));
console.log("PAGEERRORS:", JSON.stringify(errs));
await browser.close();
process.exit(0);
