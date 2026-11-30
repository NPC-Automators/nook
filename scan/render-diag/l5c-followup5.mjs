// L5-C run 5 (AUDIT ONLY): affiliate hero recount + DS analysis Analyze click.
import { chromium } from "playwright-core";
import fs from "fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const R = { notes: [] };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
{
  const pg = await bctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  R.notes.push({ affiliateNow: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").match(/\d+ listings · \d+ stores · \d+ departments/)?.[0] ?? (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 300)) });
  await pg.close();
}
await bctx.close();
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
await sp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(2500);
const db = await sp.$('[data-do="seller-demo-login"]');
if (db) { await db.click(); await sp.waitForTimeout(4000); }
await sp.close();
{
  const pg = await sctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=seller&tab=ds-centre&sub=analysis", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const btns = await pg.evaluate(() => [...document.querySelectorAll(".seller-content button")].map((b) => (b.innerText || "").trim()).filter(Boolean));
  R.notes.push({ dsAnalysisBtns: btns });
  const analyze = await pg.$(".seller-content button:has-text('Analyze')");
  if (analyze) {
    // pick first product link in the list if present, else paste a Nook product URL
    const picked = await pg.$(".seller-content a:has-text('Loop2 Demo Ceramic Mug')");
    if (picked) { await picked.click().catch(() => {}); await pg.waitForTimeout(1200); }
    await analyze.click().catch(() => {});
    await pg.waitForTimeout(3000);
    R.notes.push({ dsAnalyzeResult: await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(-1600)) });
    await pg.screenshot({ path: DIR + "l5c5-ds-analyze-1280.png" });
  } else R.notes.push({ dsAnalyzeResult: "NO ANALYZE BUTTON" });
  await pg.close();
}
await sctx.close();
await browser.close();
fs.writeFileSync(DIR + "l5c-followup5.json", JSON.stringify(R, null, 2));
console.log(JSON.stringify(R.notes, null, 1).slice(0, 3000));
