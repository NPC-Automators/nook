import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const SRC = "/uploads/be1e9e27-16b8-49ae-b5ac-aac4d747ed46.webp";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("requestfailed", (r) => console.log("REQFAILED:", r.url().slice(0, 100), r.failure()?.errorText));
page.on("pageerror", (e) => console.log("PAGEERROR:", String(e).slice(0, 200)));
await page.route(new URL(SRC, BASE).href, (route) => { console.log("ROUTE HIT, aborting"); route.abort("failed"); });
await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForSelector(".rich-card", { timeout: 25000 });
await page.waitForTimeout(3000);
const res = await page.evaluate((src) => ({
  fallbackFn: typeof window.__nookImgFallback,
  installed: !!window.__nookImgFallbackInstalled,
  imgState: [...document.querySelectorAll(".rich-card img")].filter((i) => i.getAttribute("src") === src).map((i) => ({ complete: i.complete, naturalWidth: i.naturalWidth })),
  fallbackCount: document.querySelectorAll(".rich-card .product-no-image").length,
  suiteDataHasFallback: !!document.querySelector('img[onerror*="nookImgFallback"]'),
}), SRC);
console.log(JSON.stringify(res, null, 1));
await browser.close();
