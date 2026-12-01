// L66-C fresh-eyes + perf: full sweep EN/BN 1280/390, perf timings, fresh-eyes
// checks (PDP features, store, help, footer, account logged-out, DS/business,
// notifications, coins/coupons, checkout copy). Real Chromium, local :3000.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "C-fresheyes-perf", errors: [], sweep: [], perf: {}, fresh: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const has = (t, s) => (t || "").includes(s);

// ---------- Sweep: 14 views x EN/BN x 1280/390 ----------
{
  const res = await fetch(B + "/api/v1/products?per_page=1"); const d = await res.json(); const pid = d.items?.[0]?.id;
  const views = [
    ["home", B + "/"], ["deals", B + "/?department=deals#catalogue"], ["search", B + "/?q=sneakers"],
    ["categories", B + "/commerce.html?view=categories"], ["account", B + "/commerce.html?view=account"],
    ["seller", B + "/commerce.html?view=seller"], ["seller-register", B + "/commerce.html?view=seller-register"],
    ["cart", B + "/commerce.html?view=cart"], ["orders", B + "/commerce.html?view=orders"],
    ["help", B + "/commerce.html?view=help"], ["store", B + "/commerce.html?view=store&id=demo-store"],
    ["wholesale", B + "/commerce.html?view=wholesale"], ["pdp", B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`],
    ["affiliate", B + "/commerce.html?view=affiliate"],
  ];
  for (const [name, url] of views) {
    for (const lang of ["en", "bn"]) {
      for (const w of [1280, 390]) {
        const { ctx, page } = await ctxWith(w, lang);
        const errs = [];
        page.on("pageerror", (e) => errs.push(String(e).slice(0, 120)));
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
          await sleep(3000);
          const info = await page.evaluate(() => ({
            sw: document.documentElement.scrollWidth, iw: window.innerWidth,
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            cards: document.querySelectorAll(".product-card").length,
            mainLen: (document.querySelector("#suite-main, #market-main")?.innerText ?? "").length,
            hashLinks: [...document.querySelectorAll("a[href='#'], a[href='']")].length,
          }));
          out.sweep.push({ name, lang, w, ...info, pageErrors: errs });
        } catch (e) { out.sweep.push({ name, lang, w, error: String(e).slice(0, 160) }); }
        await ctx.close();
      }
    }
  }
}

// ---------- Perf: DCL + TTFB, local + live tunnel ----------
{
  const t0 = Date.now();
  const times = {};
  for (const [name, url] of [["home", B + "/"], ["productsApi", B + "/api/v1/products?per_page=1"], ["account", B + "/commerce.html?view=account"]]) {
    const s = Date.now();
    const r = await fetch(url);
    await r.text();
    times[name] = Date.now() - s;
  }
  const { ctx, page } = await ctxWith(1280, "en");
  const perfRuns = {};
  for (const [name, url] of [["home", B + "/"], ["deals", B + "/?department=deals#catalogue"], ["wholesale", B + "/commerce.html?view=wholesale"]]) {
    const runs = [];
    for (let i = 0; i < 2; i++) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const m = await page.evaluate(() => { const n = performance.getEntriesByType("navigation")[0]; return { dcl: Math.round(n?.domContentLoadedEventEnd || 0), cardsAt15: 0 }; });
      await sleep(1500);
      const cards = await page.evaluate(() => document.querySelectorAll(".product-card").length);
      runs.push({ dclMs: m.dcl, cardsAtDCLplus15s: cards });
    }
    perfRuns[name] = runs;
  }
  await ctx.close();
  out.perf = { fetchMs: times, renderRuns: perfRuns, wallMs: Date.now() - t0 };
  // live tunnel TTFB medians (3 runs)
  try {
    const live = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const s = Date.now(); const r = await fetch(live + "/"); await r.text();
      runs.push(Date.now() - s);
    }
    out.perf.liveHomeMs = runs; out.perf.liveHomeMedianMs = [...runs].sort((a, b) => a - b)[1]; out.perf.liveUrl = live;
  } catch (e) { out.perf.liveError = String(e).slice(0, 120); }
}

// ---------- Fresh-eyes ----------
{
  const { ctx, page } = await ctxWith(1280, "en");
  const res = await fetch(B + "/api/v1/products?per_page=1"); const dd = await res.json(); const pid = dd.items?.[0]?.id;
  // PDP features
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.fresh.pdp = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return {
      hasReviewsTab: /Customer Reviews/.test(t), hasQA: /Questions & Answers/.test(t),
      hasBundle: /Frequently bought together/.test(t), hasServiceCommitment: /Service commitment/.test(t),
      hasShare: /Share/.test(t), hasSizeGuide: /Size guide/.test(t),
      reviewCount: (t.match(/Customer Reviews \((\d+)\)/) || [])[1] ?? null,
      has1ReviewsNit: t.includes("1 Reviews"),
    };
  });
  // footer links resolve
  const footerLinks = await page.evaluate(() => [...document.querySelectorAll("footer a, #market-footer a")].map((a) => a.getAttribute("href")).filter(Boolean));
  const dead = [];
  for (const href of [...new Set(footerLinks)].slice(0, 30)) {
    try { const u = new URL(href, B); const r = await fetch(u.href, { method: "GET", redirect: "manual" }); if (r.status >= 400) dead.push({ href, status: r.status }); } catch (e) { dead.push({ href, error: String(e).slice(0, 60) }); }
  }
  out.fresh.footer = { total: footerLinks.length, dead };
  // account logged-out: tabs clickable, no eternal skeleton
  await page.goto(B + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.accountLoggedOut = await page.evaluate(() => ({ text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 200), hasSignIn: /Sign in/i.test(document.querySelector("#suite-main")?.innerText ?? "") }));
  // coins + coupons pages
  await page.goto(B + "/commerce.html?view=coins", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.coins = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120) }));
  await page.goto(B + "/commerce.html?view=coupons", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.coupons = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 120) }));
  // DS / business pages
  await page.goto(B + "/commerce.html?view=dropshipping", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.dropshipping = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160) }));
  await page.goto(B + "/commerce.html?view=notifications", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.notifications = await page.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160) }));
  // checkout guest copy (logged out cart -> checkout)
  await page.goto(B + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.cartLoggedOut = await page.evaluate(() => ({ text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 200) }));
  // search-by-image / AI search entry points present?
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.fresh.homeExtras = await page.evaluate(() => {
    const t = document.body.innerText;
    // Selector-based (not innerText): the camera button is icon-only, innerText is blind to it (L45–L47 lesson).
    const cam = document.querySelector(".search-image, button[aria-label*='image' i], button[title*='image' i]");
    const camBox = cam ? cam.getBoundingClientRect() : null;
    return { hasImageSearchText: /search by image|image search/i.test(t), hasAiSearch: /AI search/i.test(t), hasChoiceStrip: /Choice/.test(t), heroDots: document.querySelectorAll(".hero-dot").length,
      cameraBtn: cam ? { aria: cam.getAttribute("aria-label") || cam.getAttribute("title"), w: Math.round(camBox.width), h: Math.round(camBox.height), visible: camBox.width > 0 && camBox.height > 0 } : null };
  });
  // L66 fresh-eyes extras: empty-search state + checkout logged-out render
  await page.goto(B + "/?q=zzzznoresults123", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.emptySearch = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, cards: document.querySelectorAll(".product-card").length, text: (document.querySelector("#suite-main, #market-main")?.innerText ?? "").slice(0, 200) }));
  await page.goto(B + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.checkoutLoggedOut = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 220) }));
  await ctx.close();
  // BN sweep leftover scan on key buyer pages (fresh-eyes BN pass)
  const { ctx: ctx2, page: p2 } = await ctxWith(1280, "bn");
  const bnChecks = [];
  for (const [name, url] of [["home", B + "/"], ["help", B + "/commerce.html?view=help"], ["store", B + "/commerce.html?view=store&id=demo-store"], ["orders", B + "/commerce.html?view=orders"], ["cart", B + "/commerce.html?view=cart"]]) {
    await p2.goto(url, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    const t = await p2.evaluate(() => (document.querySelector("#suite-main, #market-main")?.innerText ?? ""));
    const latin = (t.match(/[A-Za-z]{4,}/g) || []).filter((w) => !["Nook", "Dhaka", "BDT", "COD", "KYC", "SKU"].includes(w));
    bnChecks.push({ name, latinSample: [...new Set(latin)].slice(0, 12), latinCount: latin.length });
  }
  out.fresh.bnScan = bnChecks;
  await ctx2.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66c-audit.json", JSON.stringify(out, null, 2));
const fails = out.sweep.filter((r) => r.overflow || (r.pageErrors && r.pageErrors.length) || r.error);
console.log("L66-C done.");
console.log(`sweep ${out.sweep.length} loads, ${fails.length} with overflow/errors`);
console.log("fails:", JSON.stringify(fails.slice(0, 10)));
console.log("perf:", JSON.stringify(out.perf));
console.log("fresh:", JSON.stringify(out.fresh).slice(0, 1200));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
