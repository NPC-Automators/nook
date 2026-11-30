import { chromium } from "playwright-core";
const B = "http://127.0.0.1:3000";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
async function leavesFor(lang, url, w = 1280) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 160)));
  await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await sleep(3500);
  const text = await page.evaluate(() => document.body.innerText);
  const leaves = await page.evaluate(() => {
    const all = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let n;
    while ((n = walk.nextNode())) {
      if (n.children.length === 0) {
        const t = (n.textContent || "").trim();
        if (/[A-Za-z]{2,}/.test(t) && t.length < 220) all.push(t.slice(0, 160));
      }
    }
    return all;
  });
  await ctx.close();
  return { text, leaves, errs };
}
const pid = "spykar-men-stripes-grey-sweaters";
for (const [name, url] of [["affiliate", "/commerce.html?view=affiliate"], ["ipr", "/commerce.html?view=ipr"], ["wholesale", "/commerce.html?view=wholesale"], ["categories", "/commerce.html?view=categories"], ["pdp", "/commerce.html?view=product&id=" + pid]]) {
  const bn = await leavesFor("bn", url);
  const en = await leavesFor("en", url);
  out[name] = { bnLeaves: bn.leaves, bnErrs: bn.errs, enSample: en.leaves.slice(0, 8) };
  console.log(`== ${name} BN leaves=${bn.leaves.length} errs=${bn.errs.length}`);
}
// PDP checks: reviews label + control sizes (EN)
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=product&id=" + pid, { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.pdpControls = await page.evaluate(() => {
    const res = {};
    const q = (sel) => [...document.querySelectorAll(sel)].map((el) => {
      const r = el.getBoundingClientRect();
      return { text: (el.textContent || "").trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height), cls: (el.className || "").toString().slice(0, 60) };
    }).filter((x) => x.h > 0);
    res.variantBtns = q(".pdp-variant button, [data-variant] button, .variant-btn");
    res.qtyStepper = q(".qty-stepper button, .pdp-qty button");
    res.sizeGuide = q("button").filter((b) => /size guide/i.test(b.text));
    res.couponBtns = q("button").filter((b) => /% off/i.test(b.text));
    res.retailWholesale = q("button").filter((b) => /retail|wholesale/i.test(b.text));
    res.carouselArrows = q(".carousel-arrow, [data-carousel] button, .pdp-gallery button");
    res.viewAll = q("button, a").filter((b) => /view all/i.test(b.text));
    res.couponCenter = q("a, button").filter((b) => /coupon center/i.test(b.text));
    res.reviewsLabel = [...document.querySelectorAll("*")].filter((e) => e.children.length === 0 && /Reviews? ·/.test(e.textContent || "")).map((e) => e.textContent.trim().slice(0, 60));
    res.serviceBlock = [...document.querySelectorAll("*")].filter((e) => e.children.length === 0 && /Service commitment|Shipping Free|Return & refund|Security & Privacy/i.test(e.textContent || "")).map((e) => e.textContent.trim().slice(0, 90));
    return res;
  });
  console.log(JSON.stringify(out.pdpControls, null, 1));
  // categories search input height
  await page.goto(B + "/commerce.html?view=categories", { waitUntil: "domcontentloaded" });
  await sleep(2500);
  out.catSearch = await page.evaluate(() => [...document.querySelectorAll("input")].map((el) => {
    const r = el.getBoundingClientRect();
    return { ph: el.placeholder || "", h: Math.round(r.height), w: Math.round(r.width) };
  }).filter((x) => x.h > 0));
  console.log("catSearch", JSON.stringify(out.catSearch));
  await ctx.close();
}
import fs from "node:fs";
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l25r1-preprobe.json", JSON.stringify(out, null, 1));
await browser.close();
console.log("WROTE l25r1-preprobe.json");
