// U1 Loop 18 AFTER fixes: re-run baseline checks + F-8 section check.
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const ORDER_ID = "1ffc6eed-a559-44f5-887e-7f3ef0869d22";
const ORDER_RESOLVED_DISPUTE = "70f22262-0b1c-475c-aca8-8fac6988a103";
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

for (const w of [1280, 390]) {
  const ctx = await newCtx(null, "bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F1-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  results[`F1-cart-bn-${w}`] = await txt(page, "#suite-main");
  await page.screenshot({ path: `${OUT}/u1-after-f1-cart-bn-${w}.png` });
  await ctx.close();
}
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
    tileCircle: [...document.querySelectorAll(".landing-tile .tile-circle")].map((x) => x.innerText),
    moreWays: document.querySelector(".more-ways h2")?.innerText ?? null,
    forYou: document.querySelector(".for-you-pill")?.innerText ?? null,
  }));
  await page.screenshot({ path: `${OUT}/u1-after-f2-dept-bn-${w}.png` });
  await ctx.close();
}
const buyerTok = await login("esc-test-buyer@nook.demo", "EscTest-2026!");
{
  const ctx = await newCtx(buyerTok, "bn", 1280, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F3: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=order&id=${ORDER_ID}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results["F3-timeline-bn"] = await txt(page, ".order-timeline");
  await page.screenshot({ path: `${OUT}/u1-after-f3-order-bn-1280.png` });
  const invBtn = await page.$('[data-do="invoice"]');
  if (invBtn) {
    await invBtn.click();
    await page.waitForTimeout(2500);
    results["invoice-modal-bn"] = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? null);
    await page.screenshot({ path: `${OUT}/u1-after-invoice-bn-1280.png` });
  }
  // F-8 section on an order whose dispute resolved via accepted counter-offer
  await page.goto(`${B}/commerce.html?view=order&id=${ORDER_RESOLVED_DISPUTE}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results["F8-section-resolved"] = await page.evaluate(() => {
    const h3 = [...document.querySelectorAll("h3")].find((x) => x.innerText.includes("বিরোধ") || x.innerText.includes("Dispute"));
    const sec = h3?.parentElement?.innerText ?? null;
    return { h3: h3?.innerText ?? null, sectionHasCounter: sec?.includes("Counter-offer") || sec?.includes("পাল্টা প্রস্তাব"), sectionHasLink: sec?.includes("Disputes tab") || sec?.includes("বিরোধ ট্যাবে"), snippet: sec?.slice(0, 300) ?? null };
  });
  await page.screenshot({ path: `${OUT}/u1-after-f8-section-1280.png` });
  await ctx.close();
}
for (const w of [1280, 390]) {
  const ctx = await newCtx(buyerTok, "bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`F7-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=orders`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`F7-orders-${w}`] = await page.evaluate(() => ({
    hasFrom: !!document.querySelector("#orders-from"),
    hasTo: !!document.querySelector("#orders-to"),
    rows: document.querySelectorAll(".stack article").length,
  }));
  await page.fill("#orders-from", "2026-11-01");
  await page.fill("#orders-to", "2026-11-15");
  await page.click('.orders-search button[type="submit"]');
  await page.waitForTimeout(4000);
  results[`F7-filtered-${w}`] = await page.evaluate(() => ({ rows: document.querySelectorAll(".stack article").length, url: location.search }));
  await page.screenshot({ path: `${OUT}/u1-after-f7-orders-bn-${w}.png` });
  await ctx.close();
}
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
    const rangeSpan = shipFee?.querySelector(".nowrap");
    return {
      titlePx: cs(h1, "fontSize"),
      pricePx: cs(price, "fontSize"),
      priceColor: cs(price, "color"),
      buyNowBg: cs(buyNow, "backgroundColor"),
      skuLine: document.querySelector(".review-link")?.innerText ?? null,
      skuTitle: document.querySelector(".review-link span[title]")?.getAttribute("title") ?? null,
      shipFeeText: shipFee?.innerText ?? null,
      shipFeeHeight: shipFee?.getBoundingClientRect().height ?? null,
      rangeNowrapped: !!rangeSpan,
      rangeRect: rangeSpan ? (() => { const r = rangeSpan.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; })() : null,
    };
  });
  // specs tab SKU
  const specsBtn = await page.$('[data-do="product-tab"][data-value="specs"]');
  if (specsBtn) {
    await specsBtn.click();
    await page.waitForTimeout(1200);
    results[`PDP-specs-sku-${w}`] = await page.evaluate(() => {
      const dd = [...document.querySelectorAll(".tab-content dl.facts dd")].find((d) => d.previousElementSibling?.innerText === "SKU");
      return dd ? { text: dd.innerText, title: dd.getAttribute("title") } : null;
    });
  }
  await page.screenshot({ path: `${OUT}/u1-after-pdp-en-${w}.png` });
  await ctx.close();
}
console.log(JSON.stringify(results, null, 1));
console.log("PAGEERRORS:", JSON.stringify(errs));
await browser.close();
