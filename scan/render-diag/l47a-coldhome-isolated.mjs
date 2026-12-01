// L47-A supplementary: 3 cold loads of HOME, record DCL + time to first .product-card (fresh context each, isolated).
import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const out = { loop: 47, lane: "l47a-coldhome-isolated", runs: [] };
for (let i = 0; i < 3; i++) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e).slice(0,120)));
  const t0 = Date.now();
  await page.goto("http://127.0.0.1:3000/", { waitUntil: "domcontentloaded" });
  const dcl = Math.round(performance.now() ? 0 : 0); // placeholder, real timing below
  const timing = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    return { domContentLoaded: Math.round(nav ? nav.domContentLoadedEventEnd : -1), load: Math.round(nav ? nav.loadEventEnd : -1) };
  });
  // time to first card: poll for .product-card
  let firstCardMs = null;
  for (let k = 0; k < 60; k++) {
    const n = await page.evaluate(() => document.querySelectorAll(".product-card").length);
    if (n > 0) { firstCardMs = Date.now() - t0; break; }
    await page.waitForTimeout(100);
  }
  const cards15 = await page.evaluate(() => document.querySelectorAll(".product-card").length);
  out.runs.push({ run: i+1, dclMs: timing.domContentLoaded, loadMs: timing.load, firstCardMs, cardsAtFirstCardCheck: cards15, pageErrors: errs });
  console.log(`run ${i+1}: DCL=${timing.domContentLoaded}ms load=${timing.load}ms firstCard=${firstCardMs}ms errors=${errs.length}`);
  await ctx.close();
}
await b.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l47a-coldhome-isolated.json", JSON.stringify(out, null, 2));
console.log("L47-A coldhome done.");
