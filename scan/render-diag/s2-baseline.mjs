// S2 Loop 17 baseline: bn-mode department select + home SuperDeals badges + store page leaks, BEFORE fixes.
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", String(e).slice(0, 200)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};

// set bn before load
await page.addInitScript(() => localStorage.setItem("nook-market-store-language", "bn"));

await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.homeCards = await page.evaluate(() => document.querySelectorAll(".product-card").length);
out.deptSelect = await page.evaluate(() => {
  const sel = document.querySelector("#market-header select, header select");
  if (!sel) return "NO SELECT";
  return [...sel.options].map((o) => o.textContent.trim());
});
out.superDealsBadges = await page.evaluate(() =>
  [...document.querySelectorAll(".superdeals-badge")].slice(0, 5).map((b) => b.textContent.trim()));
out.imgUnavailable = await page.evaluate(() =>
  [...document.querySelectorAll(".product-no-image")].slice(0, 5).map((s) => s.textContent.trim()));

await page.goto(LOCAL + "/commerce.html?view=store&id=demo-store", { waitUntil: "domcontentloaded" });
await sleep(5000);
out.storeText = await page.evaluate(() => {
  const t = document.body.innerText;
  const hits = {};
  for (const s of ["Free shipping on orders over", "Sign in to see this store's coupons", "Search in this store", "Orders"]) {
    hits[s] = t.includes(s);
  }
  return hits;
});
out.storeSearchPlaceholder = await page.evaluate(() => document.querySelector("[data-store-search]")?.placeholder ?? "NO INPUT");
out.storeSorts = await page.evaluate(() => [...document.querySelectorAll("[data-store-sort]")].map((b) => b.textContent.trim()));

console.log(JSON.stringify(out, null, 2));
fs.writeFileSync(`${DIR}/s2-baseline.json`, JSON.stringify(out, null, 2));
await browser.close();
