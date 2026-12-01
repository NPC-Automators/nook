// L66 isolated cold-load re-probe: single browser, no parallel load.
// Deals EN @1280 cards at 1.5s / 3.5s, 3 fresh runs (new context each).
import { chromium } from "playwright-core";
import fs from "fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
const out = { loop: 66, lane: "l66c-cold-isolated", runs: [] };
for (let i = 0; i < 3; i++) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0,120)));
  await page.goto(B + "/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const c15 = await page.evaluate(() => document.querySelectorAll(".product-card").length);
  await page.waitForTimeout(2000);
  const c35 = await page.evaluate(() => document.querySelectorAll(".product-card").length);
  out.runs.push({ run: i+1, c15, c35, pageErrors: errs });
  console.log(`run ${i+1}: 1.5s=${c15} 3.5s=${c35} errors=${errs.length}`);
  await ctx.close();
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66c-cold-isolated.json", JSON.stringify(out, null, 2));
console.log("L66c-cold done.");
