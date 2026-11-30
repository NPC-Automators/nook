import { chromium } from "playwright-core";
const BASE = "http://127.0.0.1:3000";
const SRC = "/uploads/be1e9e27-16b8-49ae-b5ac-aac4d747ed46.webp";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// block service workers entirely: isolates the page-route behaviour
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
const page = await ctx.newPage();
let fails = 0, reqs = 0;
page.on("requestfailed", (r) => { if (r.url().includes("be1e9e27")) fails++; });
page.on("request", (r) => { if (r.url().includes("be1e9e27")) reqs++; });
await page.route(new URL(SRC, BASE).href, (route) => route.abort("failed"));
await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForSelector(".rich-card", { timeout: 25000 });
await page.waitForTimeout(3000);
const res = await page.evaluate((src) => ({
  imgs: [...document.querySelectorAll(".rich-card img")].filter((i) => i.getAttribute("src") === src).map((i) => ({ complete: i.complete, naturalWidth: i.naturalWidth })),
  fallbackCount: document.querySelectorAll(".rich-card .product-no-image").length,
}), SRC);
console.log("SW-BLOCKED:", JSON.stringify(res), "reqs:", reqs, "fails:", fails);
await browser.close();
