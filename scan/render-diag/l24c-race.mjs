// L24-C race fills (F3 IPR fix re-verify; RFQ suspect; affiliate carry-over) + BN deals 1280 re-probe.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
async function race(view, firstSel, vals, label) {
  for (let run = 1; run <= 2; run++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
    const t0 = Date.now();
    await page.goto(B + `/commerce.html?view=${view}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(firstSel, { timeout: 15000 });
    const filledAt = Date.now() - t0;
    for (const [sel, v] of vals) await page.fill(sel, v);
    const samples = [];
    for (let i = 0; i < 20; i++) { await page.waitForTimeout(200); samples.push(await page.evaluate((ss) => ss.map((s) => document.querySelector(s)?.value ?? null), vals.map(([s]) => s))); }
    const survived = samples.every((s) => s.every((v, i) => v === vals[i][1]));
    out[`${label}-run${run}`] = { filledAtMs: filledAt, survived4s: survived, first: samples[0], last: samples[samples.length - 1], pageErrors: errs };
    console.log(`${label} run${run}: filledAt=${filledAt}ms survived=${survived} first=${JSON.stringify(samples[0])} last=${JSON.stringify(samples[samples.length - 1])}`);
    await ctx.close();
  }
}
await race("ipr", 'input[name="holder_name"]', [['input[name="holder_name"]', "L24C Test Holder"], ['input[name="contact_email"]', "l24c-ipr@nook.test"]], "ipr");
await race("rfq", 'input[name="product"]', [['input[name="product"]', "Phone cases"], ['input[name="destination"]', "Dhaka"]], "rfq");
await race("affiliate", 'input[name="name"]', [['input[name="name"]', "L24C Tester"], ['input[name="email"]', "l24c-aff@nook.test"]], "affiliate");
// BN deals 1280 re-probe, 3 runs, 6s wait
for (let run = 1; run <= 3; run++) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-market-store-language", "bn"); });
  const page = await ctx.newPage();
  await page.goto(B + "/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const r = await page.evaluate(() => ({ cards: document.querySelectorAll(".product-card, .rich-card").length, txt: (document.querySelector("#suite-main")?.innerText || document.body.innerText).slice(0, 120).replace(/\n+/g, " | ") }));
  console.log(`bn-deals-1280 run${run}: cards=${r.cards} txt=${r.txt}`);
  out[`bnDeals1280-run${run}`] = r;
  if (run === 1) await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-bn-deals-1280.png" });
  await ctx.close();
}
// BN 390 wholesale overflow measure (exact scrollWidth + offending element)
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-market-store-language", "bn"); });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const r = await page.evaluate(() => {
    const wide = [...document.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > 390.5).map((el) => ({ tag: el.tagName, cls: (el.className?.toString() || "").slice(0, 60), right: Math.round(el.getBoundingClientRect().right), w: Math.round(el.getBoundingClientRect().width) })).slice(0, 8);
    return { scrollW: document.documentElement.scrollWidth, wide };
  });
  console.log("bn-wholesale-390:", JSON.stringify(r));
  out["bnWholesale390"] = r;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-bn-wholesale-390.png" });
  await ctx.close();
}
await browser.close();
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-race.json", JSON.stringify(out, null, 2));
console.log("RACE DONE");
