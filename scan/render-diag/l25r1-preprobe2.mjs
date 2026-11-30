import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const PID = "00a854be-6820-46db-b84c-54d3145599dd";
const out = {};
async function probe(lang, url, w, waitFor) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
  if (waitFor) { try { await page.waitForSelector(waitFor, { timeout: 15000 }); } catch {} }
  await sleep(1500);
  const text = await page.evaluate(() => document.body.innerText);
  await ctx.close();
  return { text, errs };
}
// PDP EN + BN with correct UUID, wait for price box (products loaded)
for (const lang of ["en", "bn"]) {
  const r = await probe(lang, "/commerce.html?view=product&id=" + PID, 1280, "#pdp-price-value");
  out["pdp_" + lang] = { errs: r.errs, text: r.text };
  console.log(`--- PDP ${lang} errs=${r.errs.length}`);
  for (const pat of ["Reviews", "Review", "Service commitment", "Shipping", "Delivery", "Return & refund", "Security & Privacy", "Not listed", "পাঠানো হবে", "Size guide", "10% off"]) {
    const lines = r.text.split("\n").filter((l) => l.includes(pat));
    if (lines.length) console.log(`  [${pat}]`, JSON.stringify(lines.slice(0, 4)));
  }
}
// PDP control measurements EN 1280 + 390
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=product&id=" + PID, { waitUntil: "domcontentloaded" });
  try { await page.waitForSelector("#pdp-price-value", { timeout: 15000 }); } catch {}
  await sleep(1200);
  out["pdp_controls_" + w] = await page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const meas = (els) => els.filter(vis).map((el) => { const r = el.getBoundingClientRect(); return { t: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40), w: Math.round(r.width), h: Math.round(r.height), cls: String(el.className || "").slice(0, 50) }; });
    const allBtns = [...document.querySelectorAll("button")];
    const allLinks = [...document.querySelectorAll("a")];
    return {
      variantBtns: meas(allBtns.filter((b) => /^(S|M|L|XL|XXL)$/.test((b.textContent || "").trim()))),
      qtyBtns: meas(allBtns.filter((b) => /^(−|-|\+|–)$/.test((b.textContent || "").trim()))),
      sizeGuide: meas(allBtns.filter((b) => /size guide/i.test(b.textContent || ""))),
      couponStrip: meas(allBtns.filter((b) => /% off on/i.test(b.textContent || ""))),
      retailWholesale: meas(allBtns.filter((b) => /^(Retail|Wholesale)$/.test((b.textContent || "").trim()))),
      carouselArrows: meas(allBtns.filter((b) => /^(‹|›|<|>)$/.test((b.textContent || "").trim()))),
      viewAll: meas([...allBtns, ...allLinks].filter((b) => /view all/i.test(b.textContent || ""))),
      couponCenter: meas([...allBtns, ...allLinks].filter((b) => /coupon center/i.test(b.textContent || ""))),
      buybar: meas(allBtns.filter((b) => /add to cart|buy now/i.test(b.textContent || ""))),
    };
  });
  console.log(`--- PDP controls ${w}`, JSON.stringify(out["pdp_controls_" + w], null, 1));
  await ctx.close();
}
// Categories EN + BN, wait for department cards
for (const lang of ["en", "bn"]) {
  const r = await probe(lang, "/commerce.html?view=categories", 1280, ".department-card");
  out["cat_" + lang] = r.text;
  console.log(`--- CAT ${lang} errs=${r.errs.length}`);
  for (const pat of ["Big Sale", "Up to", "Shop deals", "Find a category", "departments", "বড়", "ডিল", "বিভাগ"]) {
    const lines = r.text.split("\n").filter((l) => l.includes(pat));
    if (lines.length) console.log(`  [${pat}]`, JSON.stringify(lines.slice(0, 4)));
  }
}
// Wholesale BN + EN: wait for bulk grid; capture biz prompts + bar title + saleBanner presence
for (const lang of ["en", "bn"]) {
  const r = await probe(lang, "/commerce.html?view=wholesale", 1280, "#bulk-grid");
  out["ws_" + lang] = r.text;
  console.log(`--- WS ${lang} errs=${r.errs.length}`);
  for (const pat of ["Nook Business", "Phone cases", "Kitchen gadgets", "LED strip", "Big Sale", "WHOLESALE", "Try:", "নুক বিজনেস"]) {
    const lines = r.text.split("\n").filter((l) => l.includes(pat));
    if (lines.length) console.log(`  [${pat}]`, JSON.stringify(lines.slice(0, 3)));
  }
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l25r1-preprobe2.json", JSON.stringify(out, null, 1));
await browser.close();
console.log("WROTE l25r1-preprobe2.json");
