// L24-C race probes: IPR + RFQ + affiliate early-fill (F3 fix re-verify + carry-over check).
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
async function raceProbe(view, fillSel, vals, label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  const t0 = Date.now();
  await page.goto(B + `/commerce.html?view=${view}`, { waitUntil: "domcontentloaded" });
  // wait for first input to appear, fill immediately
  await page.waitForSelector(fillSel, { timeout: 15000 });
  const filledAt = Date.now() - t0;
  for (const [sel, v] of vals) await page.fill(sel, v);
  const samples = [];
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(200);
    samples.push(await page.evaluate((sels) => sels.map((s) => document.querySelector(s)?.value ?? null), vals.map(([s]) => s)));
  }
  const survived = samples.every((s) => s.every((v, i) => v === vals[i][1]));
  out[label] = { filledAtMs: filledAt, survived4s: survived, firstSample: samples[0], lastSample: samples[samples.length - 1], pageErrors: errs };
  console.log(`${label}: filledAt=${filledAt}ms survived4s=${survived} first=${JSON.stringify(samples[0])} last=${JSON.stringify(samples[samples.length - 1])}`);
  await ctx.close();
}
// IPR: find actual input names first via a quick probe
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  for (const view of ["ipr", "rfq", "affiliate"]) {
    await page.goto(B + `/commerce.html?view=${view}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const inputs = await page.evaluate(() => [...document.querySelectorAll("#suite-main input, #suite-main textarea, #suite-main select")].map((el) => ({ tag: el.tagName, name: el.name, type: el.type, ph: (el.placeholder || "").slice(0, 40) })));
    console.log(`INPUTS ${view}:`, JSON.stringify(inputs));
    out[view + "Inputs"] = inputs;
  }
  await ctx.close();
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-race-inputs.json", JSON.stringify(out, null, 2));
console.log("RACE-INPUTS DONE");
