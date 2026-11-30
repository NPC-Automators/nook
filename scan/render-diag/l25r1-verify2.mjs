import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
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
  const r = await page.evaluate(() => ({
    textContent: document.body.textContent,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  await ctx.close();
  return { ...r, errs };
}
for (const lang of ["bn", "en"]) {
  const a = await probe(lang, "/commerce.html?view=affiliate", 1280, ".policy-body");
  out["affiliate_" + lang] = { errs: a.errs, heroCounts: lang === "bn" ? ["৭২৫টি পণ্য", "১২টি দোকান", "২৯টি বিভাগ"].filter((s) => a.textContent.includes(s)) : ["725 listings", "12 stores", "29 departments"].filter((s) => a.textContent.includes(s)), fallbackShown: a.textContent.includes("বাংলাদেশি দোকানগুলোর বাড়তে থাকা ক্যাটালগ") || a.textContent.includes("A growing catalogue") };
  console.log("affiliate_" + lang, JSON.stringify(out["affiliate_" + lang]));
  const w = await probe(lang, "/commerce.html?view=wholesale", 1280, "#bulk-grid");
  out["wholesaleSvc_" + lang] = { errs: w.errs, services: lang === "bn" ? ["আর্থিক সেবা", "আইটেম বিশ্লেষণ", "ড্রপশিপিং API", "পণ্য সোর্সিংয়ের জন্য RFQ", "ব্যবসা শুরুর টিপস"].filter((s) => w.textContent.includes(s)) : ["Financial services", "Item analysis", "Dropshipping API", "RFQ for product sourcing", "Tips for starting your business"].filter((s) => w.textContent.includes(s)) };
  console.log("wholesaleSvc_" + lang, JSON.stringify(out["wholesaleSvc_" + lang]));
}
// overflow @390 after CSS changes
for (const [name, url, sel] of [["home", "/", ".mini-card, .rich-card"], ["wholesale", "/commerce.html?view=wholesale", "#bulk-grid"], ["pdp", "/commerce.html?view=product&id=00a854be-6820-46db-b84c-54d3145599dd", "#pdp-price-value"], ["categories", "/commerce.html?view=categories", ".department-card"]]) {
  for (const lang of ["en", "bn"]) {
    const r = await probe(lang, url, 390, sel);
    out[`overflow_${name}_${lang}_390`] = { errs: r.errs, overflowPx: r.overflow };
    console.log(`overflow ${name} ${lang} 390: ${r.overflow}px errs=${r.errs.length}`);
  }
}
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l25r1-verify2.json", JSON.stringify(out, null, 1));
await browser.close();
console.log("WROTE l25r1-verify2.json");
