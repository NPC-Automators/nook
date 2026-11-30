import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch {} });
const page = await ctx.newPage();
await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
await new Promise((r) => setTimeout(r, 4000));
const out = await page.evaluate(() => ({
  cart: document.querySelector('.floating-rail [data-panel="cart"]').outerHTML,
  coupons: document.querySelector('.floating-rail a[href*="tab=coupons"]').outerHTML,
}));
console.log("CART:", out.cart);
console.log("COUPONS:", out.coupons);
await browser.close();
