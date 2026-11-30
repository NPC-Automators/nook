// L24-C perf probe E: DCL + first-content, fresh contexts, 2 runs each.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const PAGES = [
  ["home", "/", ".product-card"],
  ["deals", "/?department=deals#catalogue", ".product-card"],
  ["search", "/?q=shirt", ".product-card"],
  ["pdp", `/commerce.html?view=product&id=${PDP}`, "#suite-main h1, #suite-main h2"],
  ["account", "/commerce.html?view=account", "#suite-main"],
  ["seller", "/commerce.html?view=seller", "#suite-main"],
  ["wholesale", "/commerce.html?view=wholesale", "#suite-main"],
];
const rows = [];
for (const [name, url, sel] of PAGES) {
  for (let run = 1; run <= 2; run++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
    const t0 = Date.now();
    await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
    const dcl = await page.evaluate(() => performance.timing.domContentLoadedEventEnd - performance.timing.navigationStart);
    let first = null;
    for (let i = 0; i < 100; i++) {
      const ok = await page.evaluate((s) => { const el = document.querySelector(s); return el ? (el.innerText || el.textContent || "").trim().length > 20 : false; }, sel);
      if (ok) { first = Date.now() - t0; break; }
      await page.waitForTimeout(100);
    }
    const wall = Date.now() - t0;
    rows.push({ name, run, dclMs: dcl, firstContentMs: first, wallMs: wall, pageErrors: errs });
    console.log(`${name} run${run}: DCL=${dcl}ms firstContent=${first}ms wall=${wall}ms errs=${errs.length}`);
    await ctx.close();
  }
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-perf.json", JSON.stringify(rows, null, 2));
console.log("PERF DONE");
