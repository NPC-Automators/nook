// L26 follow-up 5 (final audit sweep): (1) BN service modals via clean addInitScript
// context (follow4's in-page language switch did not take), (2) PDP Buy Now,
// (3) store page tabs, (4) search sort toolbar @390.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "follow5", errors: [], bnServices: {}, buyNow: {}, storeTabs: {}, search390: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// (1) BN service modals, clean context
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const pageBn = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 80));
  out.bnServices.pageHead = pageBn;
  await page.evaluate(() => { document.querySelector("details.biz-services summary")?.click(); });
  await sleep(800);
  for (const v of ["financial", "analysis", "api"]) {
    await page.evaluate((val) => { document.querySelector(`details.biz-services button[data-value="${val}"]`)?.click(); }, v);
    await sleep(1200);
    out.bnServices[v] = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? d.innerText.slice(0, 200) : null; });
    await page.evaluate(() => { const d = document.querySelector("dialog[open]"); d?.close(); });
    await sleep(400);
  }
  await ctx.close();
}

// (2) PDP Buy Now + (3) store tabs + (4) search sort @390 (logged-out is fine for render)
{
  const res = await fetch(B + "/api/v1/products?per_page=1"); const dd = await res.json(); const pid = dd.items?.[0]?.id;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 120)));
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.buyNow = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("#suite-main button")].map((b) => (b.innerText || "").trim()).filter((t) => /buy now|add to cart/i.test(t));
    return { buttons: btns };
  });
  await page.goto(B + "/commerce.html?view=store&id=demo-store", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.storeTabs = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll("#suite-main a, #suite-main button")].map((b) => (b.innerText || "").trim()).filter((t) => /^(All|Products|Feedback|About|Coupons)/i.test(t));
    return { tabs: [...new Set(tabs)].slice(0, 12), len: (document.querySelector("#suite-main")?.innerText ?? "").length };
  });
  await ctx.close();
  const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx3.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const p3 = await ctx3.newPage();
  await p3.goto(B + "/commerce.html?view=search&q=sneakers", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.search390 = await p3.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth, sw: document.documentElement.scrollWidth,
    sortControls: [...document.querySelectorAll("#suite-main select, #suite-main button")].map((b) => (b.innerText || b.value || "").trim()).filter((t) => /best match|orders|price|discount|newest|rating/i.test(t)).slice(0, 8),
  }));
  await ctx3.close();
}
await browser.close();
fs.writeFileSync(OUT + "l26-follow5.json", JSON.stringify(out, null, 2));
console.log("L26-follow5 done.");
console.log("bnServices:", JSON.stringify(out.bnServices).slice(0, 800));
console.log("buyNow:", JSON.stringify(out.buyNow));
console.log("storeTabs:", JSON.stringify(out.storeTabs));
console.log("search390:", JSON.stringify(out.search390));
console.log("pageerrors:", out.errors.length);
