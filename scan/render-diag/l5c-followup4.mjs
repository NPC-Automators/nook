// L5-C run 4 (AUDIT ONLY): inventory low-stock via URL param, protection
// <details> expansion, IPR lookup full result text, buyer demo-login check.
import { chromium } from "playwright-core";
import fs from "fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const R = { notes: [] };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// buyer context: check for buyer demo login on account page
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
{
  const pg = await bctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ accountPage: await pg.evaluate(() => ({ btns: [...document.querySelectorAll("button, a")].map((b) => (b.innerText || "").trim()).filter(Boolean).slice(0, 30), text: (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 600) })) });
  await pg.close();
  const pg2 = await bctx.newPage();
  await pg2.goto(BASE + "/commerce.html?view=protection", { waitUntil: "domcontentloaded" });
  await pg2.waitForTimeout(3000);
  const det = await pg2.evaluate(() => [...document.querySelectorAll("#suite-main details")].map((d) => ({ summary: d.querySelector("summary")?.innerText?.trim(), open: d.open })));
  R.notes.push({ protectionDetailsBefore: det });
  await pg2.evaluate(() => { document.querySelectorAll("#suite-main details").forEach((d) => { d.open = true; }); });
  await pg2.waitForTimeout(800);
  R.notes.push({ protectionExpandedText: await pg2.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1200)) });
  await pg2.screenshot({ path: DIR + "l5c4-protection-expanded-1280.png" });
  await pg2.close();
  const pg3 = await bctx.newPage();
  await pg3.goto(BASE + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await pg3.waitForTimeout(3000);
  const lookup = await pg3.$("#suite-main input[name='ref']");
  if (lookup) {
    await lookup.fill("NK-IPR-0000");
    await pg3.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => (x.innerText || "").trim() === "Check status"); if (b) b.click(); });
    await pg3.waitForTimeout(2500);
    const full = await pg3.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " "));
    R.notes.push({ iprLookupFull: { len: full.length, tail: full.slice(-900) } });
    await pg3.screenshot({ path: DIR + "l5c4-ipr-lookup-1280.png" });
  }
  await pg3.close();
}
await bctx.close();

// seller context
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
await sp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(2500);
const db = await sp.$('[data-do="seller-demo-login"]');
if (db) { await db.click(); await sp.waitForTimeout(4000); }
await sp.close();
{
  const pg = await sctx.newPage();
  await pg.goto(BASE + "/commerce.html?view=seller&tab=inventory&filter=low", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  R.notes.push({ invFilterLow: await pg.evaluate(() => ({ resultsLine: (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? null, rows: document.querySelectorAll(".seller-content table tbody tr").length, head: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 300) })) });
  await pg.screenshot({ path: DIR + "l5c4-inventory-low-1280.png" });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=products&status=low", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  R.notes.push({ prodStatusLow: await pg.evaluate(() => ({ chips: (document.querySelector(".seller-content")?.innerText ?? "").match(/Active: \d+.*?Out of stock: \d+/)?.[0] ?? null, rows: document.querySelectorAll(".seller-content table tbody tr").length, total: (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) (products|results)/)?.[0] ?? null, head: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 400) })) });
  await pg.screenshot({ path: DIR + "l5c4-products-low-1280.png" });
  // also inventory filter=out for cross-check of the 19
  await pg.goto(BASE + "/commerce.html?view=seller&tab=inventory&filter=out", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ invFilterOut: await pg.evaluate(() => ({ resultsLine: (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? null })) });
  await pg.close();
}
await sctx.close();
await browser.close();
fs.writeFileSync(DIR + "l5c-followup4.json", JSON.stringify(R, null, 2));
console.log(JSON.stringify(R.notes, null, 1).slice(0, 4000));
