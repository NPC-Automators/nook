// T1: verify the radio fix (steps 1/2/5) + step-6 logged-out RangeError fix.
// Real Chromium, 1280 + 390. Geometry + screenshots, pageerror capture.
import { chromium } from "playwright-core";
import fs from "node:fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const BASE = "http://127.0.0.1:3000";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = { pageErrors: [], measures: {} };
for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  const key = `${vp.width}x${vp.height}`;
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.pageErrors.push({ vp: key, url: page.url(), msg: String(e).split("\n")[0] }));
  out.measures[key] = {};
  for (const s of [1, 2, 5, 6]) {
    await page.goto(BASE + `/commerce.html?view=seller-register&step=${s}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    out.measures[key][`step${s}`] = await page.evaluate(() => {
      const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
      const radios = [...document.querySelectorAll("[data-form='seller-register'] input[type='radio']")].map((i) => ({ box: rr(i), label: (i.closest("label")?.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40), labelBox: rr(i.closest("label")) }));
      const cards = [...document.querySelectorAll(".seller-type-card")].map((c) => ({ box: rr(c), radio: rr(c.querySelector("input")), strong: rr(c.querySelector("strong")), span: rr(c.querySelector("span")) }));
      const fieldsets = [...document.querySelectorAll("[data-form='seller-register'] fieldset")].map((f) => ({ box: rr(f), legend: f.querySelector("legend")?.textContent }));
      return { radios, cards, fieldsets, overflowX: document.documentElement.scrollWidth > innerWidth + 1, docW: document.documentElement.scrollWidth };
    });
    await page.screenshot({ path: `${OUT}/t1-fix-step${s}-${key}.png` });
  }
  await ctx.close();
}
fs.writeFileSync(`${OUT}/t1-fix-verify.json`, JSON.stringify(out, null, 1));
console.log("pageErrors:", JSON.stringify(out.pageErrors));
console.log(JSON.stringify(out.measures, null, 1));
await browser.close();
