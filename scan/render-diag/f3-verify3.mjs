// F3 VERIFY-3: controlled image-fallback test on the SEARCH page (.rich-card).
// Pick a card whose image loads fine (local /uploads URL), abort exactly that
// URL in a fresh context, confirm the card renders "Image unavailable".
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const OUT = { pageErrors: [] };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// control: search page, first card image that loads OK
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => OUT.pageErrors.push(`control: ${String(e).slice(0, 150)}`));
await page.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForSelector(".rich-card img", { timeout: 25000 });
await page.waitForTimeout(2000);
const control = await page.evaluate(() => {
  const imgs = [...document.querySelectorAll(".rich-card img")].map((i) => ({
    src: i.getAttribute("src"), ok: i.complete && i.naturalWidth > 0,
  }));
  const good = imgs.find((i) => i.ok);
  return {
    cards: document.querySelectorAll(".rich-card").length,
    imgs: imgs.length, goodOk: imgs.filter((i) => i.ok).length,
    fallbackSpans: document.querySelectorAll(".rich-card .product-no-image").length,
    goodSrc: good?.src ?? null,
  };
});
console.log("CONTROL:", JSON.stringify(control));
OUT.control = control;
await ctx.close();

if (!control.goodSrc) { console.log("NO GOOD IMG TO ABORT — cannot run controlled test"); }
else {
  const abs = new URL(control.goodSrc, BASE).href;
  // confirm the URL itself is genuinely alive (200) before aborting it
  const head = await fetch(abs, { method: "GET" }).then((r) => r.status).catch(() => "fetch-err");
  console.log("  aborted URL live status:", head);
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => OUT.pageErrors.push(`aborted: ${String(e).slice(0, 150)}`));
  await page2.route(abs, (route) => route.abort("failed"));
  await page2.goto(`${BASE}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page2.waitForSelector(".rich-card", { timeout: 25000 });
  await page2.waitForTimeout(3000);
  const res = await page2.evaluate((src) => {
    const spans = [...document.querySelectorAll(".rich-card .product-no-image")].map((el) => el.textContent.trim());
    const card = [...document.querySelectorAll(".rich-card")].find((c) => c.querySelector(".product-no-image"));
    return {
      cards: document.querySelectorAll(".rich-card").length,
      fallbackCount: spans.length,
      fallbackTexts: spans.slice(0, 5),
      stillHasDeadImg: [...document.querySelectorAll(".rich-card img")].some((i) => i.getAttribute("src") === src),
      sampleCardText: card ? card.innerText.replace(/\s+/g, " ").slice(0, 160) : null,
    };
  }, control.goodSrc);
  console.log("ABORTED:", JSON.stringify(res));
  OUT.aborted = { ...res, abortedSrc: abs, liveStatus: head, pass: res.fallbackCount >= 1 && res.fallbackTexts[0] === "Image unavailable" && !res.stillHasDeadImg };
  await page2.screenshot({ path: `${DIR}/f3-img-fallback-search-1280.png` });
  await ctx2.close();
}

await browser.close();
fs.writeFileSync(`${DIR}/f3-verify3.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f3-verify3.json");
console.log("SUMMARY:", JSON.stringify({ controlCards: OUT.control?.cards, controlGoodImgs: OUT.control?.goodOk, abortedPass: OUT.aborted?.pass, pageErrors: OUT.pageErrors }));
