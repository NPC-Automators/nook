// L24 F1 baseline probe (pre-fix): affiliate race 3x, wholesale BN h2s,
// wholesale @390 overflow + cause diagnosis, logo heights, "Search" leak,
// PDP review-count contradiction (Spykar + Black Bow Pearl Drop Earrings).
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const D = "/home/hatch/workspace/nook/scan/render-diag";
const SPYKAR = "00a854be-6820-46db-b84c-54d3145599dd";
const BOW = "1597f9bb-5257-4062-9cf6-ce4c7ae8a21a";
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const out = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 1. Affiliate race, 3 runs, fill ~1.5s after nav, sample to 6s ---
for (let run = 1; run <= 3; run++) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  const t0 = Date.now();
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await page.waitForSelector('form[data-pkf-form="affiliate"] input[name="name"]', { timeout: 15000 });
  // Fill as soon as the form appears (mimics the audit's ~1.2-1.8s fill).
  await page.fill('input[name="name"]', "L24F1 Tester");
  await page.fill('input[name="email"]', "l24f1-aff@nook.test");
  const filledAt = Date.now() - t0;
  const activeAtFill = await page.evaluate(() => document.activeElement?.getAttribute?.("name") ?? document.activeElement?.tagName);
  const samples = {};
  for (const at of [1500, 3000, 5000]) {
    const wait = at - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    samples["t" + at] = await page.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      return f ? { name: f.querySelector('input[name="name"]')?.value ?? null, email: f.querySelector('input[name="email"]')?.value ?? null, focus: document.activeElement?.getAttribute?.("name") ?? null } : null;
    });
  }
  const ok = ["t1500", "t3000", "t5000"].every((k) => samples[k]?.name === "L24F1 Tester" && samples[k]?.email === "l24f1-aff@nook.test");
  out[`affiliate-race-run${run}`] = { filledAtMs: filledAt, activeAtFill, samples, survived: ok, pageErrors: errs };
  console.log(`affiliate run${run}: filledAt=${filledAt}ms survived=${ok} ${JSON.stringify(samples)} errs=${JSON.stringify(errs)}`);
  if (run === 1) await page.screenshot({ path: `${D}/l24fix1-affiliate-1280.png` });
  await ctx.close();
}

// --- 2+3+5. Wholesale BN/EN h2s, overflow, "Search" leak ---
async function wholesaleProbe(lang, width, tag) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 } });
  await ctx.addInitScript((l) => { localStorage.setItem("nook-bf-modal", "1"); if (l) localStorage.setItem("nook-market-store-language", l); }, lang);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await page.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const r = await page.evaluate(() => {
    const h2s = [...document.querySelectorAll("#suite-main h2")].map((h) => h.textContent.trim());
    const searchLiterals = [...document.querySelectorAll("#suite-main *")].filter((el) => el.children.length === 0 && el.textContent.trim() === "Search").map((el) => ({ tag: el.tagName, cls: el.className, parentCls: el.parentElement?.className ?? "", aria: el.getAttribute("aria-label") ?? "" }));
    const headerSearch = [...document.querySelectorAll("header *")].filter((el) => el.children.length === 0 && /search/i.test(el.textContent || "")).map((el) => ({ tag: el.tagName, txt: el.textContent.trim().slice(0, 40), ph: el.getAttribute?.("placeholder") ?? "" }));
    const sw = document.documentElement.scrollWidth;
    const bulk = document.querySelector("#bulk-filter");
    const bulkRect = bulk ? bulk.getBoundingClientRect() : null;
    // Widest elements by right edge, with scroll-container ancestry.
    const wide = [...document.querySelectorAll("body *")].map((el) => {
      const rc = el.getBoundingClientRect();
      if (rc.right <= 390.5 || rc.width === 0) return null;
      let anc = el.parentElement, inScroll = null;
      while (anc && anc !== document.body) {
        const ox = getComputedStyle(anc).overflowX;
        if (ox === "auto" || ox === "scroll") { inScroll = anc.tagName + "." + String(anc.className).split(" ")[0]; break; }
        anc = anc.parentElement;
      }
      return { tag: el.tagName, cls: String(el.className).split(" ")[0], right: Math.round(rc.right * 10) / 10, inScroll };
    }).filter(Boolean).sort((a, b) => b.right - a.right).slice(0, 12);
    // Hide-candidate test: bulk select, then header nav, each alone.
    const hideTest = {};
    for (const [key, sel] of [["bulk-select", "#bulk-filter"], ["bulk-label", "#bulk-filter"]]) {
      const el = document.querySelector(sel);
      if (!el) { hideTest[key] = "missing"; continue; }
      const prev = el.style.display; el.style.display = "none";
      hideTest[key] = document.documentElement.scrollWidth;
      el.style.display = prev;
    }
    return { h2s, searchLiterals, headerSearch, scrollWidth: sw, bulkRight: bulkRect ? Math.round(bulkRect.right * 10) / 10 : null, bulkW: bulkRect ? Math.round(bulkRect.width * 10) / 10 : null, wide, hideTest };
  });
  out[`wholesale-${tag}`] = { ...r, pageErrors: errs };
  console.log(`wholesale ${tag}: sw=${r.scrollWidth} bulkRight=${r.bulkRight} h2s=${JSON.stringify(r.h2s)} searchLit=${JSON.stringify(r.searchLiterals)} hideTest=${JSON.stringify(r.hideTest)}`);
  console.log(`  wide: ${JSON.stringify(r.wide)}`);
  if (tag === "bn-390") await page.screenshot({ path: `${D}/l24fix1-wholesale-bn-390.png` });
  if (tag === "bn-1280") await page.screenshot({ path: `${D}/l24fix1-wholesale-bn-1280.png` });
  await ctx.close();
}
await wholesaleProbe("bn", 1280, "bn-1280");
await wholesaleProbe("bn", 390, "bn-390");
await wholesaleProbe(null, 390, "en-390");

// --- 4. Logo height @1280 + @390 ---
for (const w of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 844 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const h = await page.evaluate(() => { const el = document.querySelector(".market-logo"); if (!el) return null; const r = el.getBoundingClientRect(); return { h: Math.round(r.height * 10) / 10, w: Math.round(r.width * 10) / 10 }; });
  out[`logo-${w}`] = h;
  console.log(`logo @${w}: ${JSON.stringify(h)}`);
  await ctx.close();
}

// --- 6. PDP review counts ---
async function pdpProbe(id, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await page.goto(B + `/commerce.html?view=product&id=${id}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const before = await page.evaluate(() => {
    const tab = [...document.querySelectorAll("#product-tabs [data-do='product-tab'], #product-tabs button, #product-tabs a")].map((el) => el.textContent.trim()).find((t) => /Review/i.test(t)) ?? null;
    const ov = [...document.querySelectorAll(".pdp-info li, .pdp-info p, #suite-main li")].map((el) => el.textContent.trim()).find((t) => /from \d+ review/i.test(t)) ?? null;
    const headerLink = document.querySelector(".review-link a")?.textContent.trim() ?? null;
    return { tab, overviewBullet: ov, headerLink };
  });
  // Open Reviews tab and read the section.
  await page.evaluate(() => { [...document.querySelectorAll("[data-do='product-tab']")].find((el) => /review/i.test(el.textContent))?.click(); });
  await page.waitForTimeout(2500);
  const after = await page.evaluate(() => {
    const hist = document.querySelector(".hist-summary")?.innerText.replace(/\n/g, " ") ?? null;
    const allBtn = [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).find((t) => /^All \(\d+\)/.test(t)) ?? null;
    const rows = document.querySelectorAll(".review-card, .review-item").length;
    return { hist, allBtn, reviewRows: rows };
  });
  const api = await (await fetch(`${B}/api/v1/products/${id}/reviews`)).json();
  out[`pdp-${name}`] = { before, after, apiTotal: api.total, pageErrors: errs };
  console.log(`pdp ${name}: tab=${JSON.stringify(before.tab)} ov=${JSON.stringify(before.overviewBullet)} hist=${JSON.stringify(after.hist)} all=${JSON.stringify(after.allBtn)} apiTotal=${api.total} errs=${JSON.stringify(errs)}`);
  await page.screenshot({ path: `${D}/l24fix1-pdp-${name}-reviews-1280.png` });
  await ctx.close();
}
await pdpProbe(SPYKAR, "spykar");
await pdpProbe(BOW, "bow");

fs.writeFileSync(`${D}/l24fix1-baseline.json`, JSON.stringify(out, null, 2));
console.log("wrote l24fix1-baseline.json");
await browser.close();
