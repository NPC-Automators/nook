// L66-C empty-search follow-up: the audit's #suite-main/#market-main selector
// returns "" on index.html (home/search render elsewhere) — probe body text
// directly for the no-results state at 1280 + 390.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "l66c-emptysearch", runs: [] };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 120)));
  await page.goto(B + "/?q=zzzznoresults123", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const info = await page.evaluate(() => {
    const body = document.body.innerText || "";
    return { sw: document.documentElement.scrollWidth, iw: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      cards: document.querySelectorAll(".product-card").length,
      hasNoResults: /no results|nothing found|no products found/i.test(body),
      hasTryAnother: /try (a different|another)/i.test(body),
      mainSelector: !!document.querySelector("#suite-main, #market-main"),
      bodySnippet: body.slice(0, 400) };
  });
  out.runs.push({ w, ...info, pageErrors: errs });
  console.log(JSON.stringify(out.runs[out.runs.length - 1], null, 1));
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66c-emptysearch.json", JSON.stringify(out, null, 2));
console.log("L66c-emptysearch done.");
