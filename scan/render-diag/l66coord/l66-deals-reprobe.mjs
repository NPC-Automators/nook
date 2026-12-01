import { chromium } from "playwright-core";
import fs from "fs";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const out = { loop: 66, lane: "l66-deals-reprobe", runs: [] };
for (let i = 1; i <= 3; i++) {
  const b = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"] });
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language","en"); localStorage.setItem("nook-bf-modal","1"); } catch(e){} });
  const p = await ctx.newPage();
  const errs = []; p.on("pageerror", (e) => errs.push(String(e).slice(0,120)));
  const t0 = Date.now();
  await p.goto("http://127.0.0.1:3000/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
  const dcl = Date.now() - t0;
  await new Promise(r=>setTimeout(r,1500));
  const c15 = await p.evaluate(() => document.querySelectorAll(".product-card").length);
  await new Promise(r=>setTimeout(r,2000));
  const c35 = await p.evaluate(() => document.querySelectorAll(".product-card").length);
  out.runs.push({ run: i, dclMs: dcl, c15, c35, pageErrors: errs });
  await b.close();
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l66coord/l66-deals-reprobe.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
