// U1 Loop 18: verify U3 handoff store tabs (BN) + PDP title fix (F-5).
import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const results = {};
const errs = [];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (lang, w = 1280, h = 900) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript((l) => { if (l) localStorage.setItem("nook-market-store-language", l); }, lang);
  return ctx;
};
for (const w of [1280, 390]) {
  const ctx = await newCtx("bn", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`store-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=store&id=demo-store`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`store-tabs-bn-${w}`] = await page.evaluate(() => {
    const nav = document.querySelector(".store-tabs");
    return nav ? [...nav.querySelectorAll("button")].map((b) => b.innerText.replace(/\n/g, " ").trim()) : null;
  });
  await page.screenshot({ path: `${OUT}/u1-after-u3-storetabs-bn-${w}.png` });
  await ctx.close();
}
for (const w of [1280, 390]) {
  const ctx = await newCtx("en", w, 900);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`pdp-${w}: ${String(e).split("\n")[0].slice(0, 160)}`));
  await page.goto(`${B}/commerce.html?view=product&id=${PDP}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  results[`PDP-title-${w}`] = await page.evaluate(() => {
    const h1 = document.querySelector(".pdp-info h1");
    const price = document.querySelector(".pdp-price .money");
    const cs = (el, p) => el ? getComputedStyle(el)[p] : null;
    return { titlePx: cs(h1, "fontSize"), pricePx: cs(price, "fontSize"), buyNowBg: cs(document.querySelector('.buy-box [data-do="buy-now"]'), "backgroundColor") };
  });
  await page.screenshot({ path: `${OUT}/u1-after-pdp-title-${w}.png` });
  await ctx.close();
}
console.log(JSON.stringify(results, null, 1));
console.log("PAGEERRORS:", JSON.stringify(errs));
await browser.close();
