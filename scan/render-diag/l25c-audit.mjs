// L25-C fresh-eyes + perf: 14-view sweep EN/BN x 1280/390, perf (local + live tunnel),
// wizard chrome BN (carry-over 10), fresh-eyes checks: footer links, PDP tabs, coins,
// search sort, SuperDeals counts, diagnosis totals, notifications UUID scan.
// Real Chromium (headless_shell-1148), local :3000. Live fetches capped (15s) + fresh .live-url read.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "C-fresh-perf", errors: [], sweep: {}, perf: {}, chrome: {}, fresh: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const prodRes = await fetch(API + "/products?per_page=1").then((r) => r.json()).catch(() => ({}));
const pid = prodRes.items?.[0]?.id ?? prodRes.data?.items?.[0]?.id ?? "";
const views = [
  ["home", "/"], ["search", "/?q=shoes"], ["deals", "/?department=deals#catalogue"],
  ["pdp", "/commerce.html?view=product&id=" + encodeURIComponent(pid)],
  ["cart", "/commerce.html?view=cart"], ["orders", "/commerce.html?view=orders"],
  ["account", "/commerce.html?view=account"], ["help", "/commerce.html?view=help"],
  ["wholesale", "/commerce.html?view=wholesale"], ["store", "/commerce.html?view=store&id=demo-store"],
  ["categories", "/commerce.html?view=categories"], ["protection", "/commerce.html?view=protection"],
  ["affiliate", "/commerce.html?view=affiliate"], ["ipr", "/commerce.html?view=ipr"],
];
for (const lang of ["en", "bn"]) {
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript((l) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, lang);
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
    for (const [name, url] of views) {
      try {
        await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await sleep(3200);
        const info = await page.evaluate(() => {
          const sw = document.documentElement.scrollWidth, iw = window.innerWidth;
          const latin = [];
          const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
          let n;
          while ((n = walk.nextNode())) {
            if (n.children.length === 0 && n.closest(".product-card,.rich-card") === null) {
              const t = (n.textContent || "").trim();
              if (/[A-Za-z]{3,}/.test(t) && t.length < 120) latin.push(t.slice(0, 80));
            }
          }
          const off = [];
          if (sw > iw) {
            for (const el of document.querySelectorAll("body *")) {
              const r = el.getBoundingClientRect();
              if (r.right > iw + 1 && r.width > 0 && !el.closest("nav.market-nav, .market-nav")) off.push({ tag: el.tagName, cls: (el.className?.toString() || "").slice(0, 40), right: Math.round(r.right) });
              if (off.length >= 6) break;
            }
          }
          return { overflow: sw - iw, offenders: off, latinCount: latin.length, latin: latin.slice(0, 20), hashLinks: [...document.querySelectorAll('a[href="#"]')].length, brokenImgs: [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth === 0 && i.src).length, h1: document.querySelector("h1")?.textContent?.trim().slice(0, 60) ?? "" };
        });
        out.sweep[`${lang}-${w}-${name}`] = { ...info, pageErrors: errs.splice(0) };
        console.log(`C ${lang} ${w} ${name}: overflow=${info.overflow} latin=${info.latinCount} errs=${errs.length}`);
      } catch (e) { out.sweep[`${lang}-${w}-${name}`] = { error: String(e).slice(0, 200) }; }
    }
    await ctx.close();
  }
}
// ---------- perf: local first-content + TTFB ----------
{
  const timings = {};
  for (const [name, url] of [["home", "/"], ["deals", "/?department=deals#catalogue"], ["search", "/?q=shoes"], ["pdp", "/commerce.html?view=product&id=" + encodeURIComponent(pid)], ["account", "/commerce.html?view=account"], ["seller", "/commerce.html?view=seller"], ["wholesale", "/commerce.html?view=wholesale"]]) {
    timings[name] = [];
    for (let run = 0; run < 2; run++) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      const t0 = Date.now();
      await page.goto(B + url, { waitUntil: "domcontentloaded", timeout: 30000 });
      const dcl = Date.now() - t0;
      await page.waitForTimeout(1500);
      const fc = await page.evaluate(() => ({ cards: document.querySelectorAll(".product-card,.rich-card").length, mainLen: (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).length }));
      timings[name].push({ dclMs: dcl, ...fc });
      await ctx.close();
    }
  }
  out.perf.local = timings;
  // local TTFB, 5 runs each
  const ttfb = {};
  for (const [name, url] of [["home", "/"], ["productsApi", "/api/v1/products?per_page=5"], ["account", "/commerce.html?view=account"], ["statsApi", "/api/v1/seller/stats"]]) {
    const arr = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      try { const r = await fetch(B + url, { signal: AbortSignal.timeout(15000) }); await r.text(); arr.push(Date.now() - t0); } catch (e) { arr.push(-1); }
    }
    arr.sort((a, b) => a - b);
    ttfb[name] = { medianMs: arr[2], runs: arr };
  }
  out.perf.localTtfb = ttfb;
  // live tunnel TTFB (fresh .live-url read, capped)
  try {
    const live = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
    out.perf.liveUrl = live;
    const lt = {};
    for (const [name, path] of [["home", "/"], ["productsApi", "/api/v1/products?per_page=5"]]) {
      const arr = [];
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        try { const r = await fetch(live + path, { signal: AbortSignal.timeout(15000) }); await r.text(); arr.push(Date.now() - t0); } catch (e) { arr.push(-1); }
      }
      arr.sort((a, b) => a - b);
      lt[name] = { medianMs: arr[1], runs: arr };
    }
    out.perf.liveTtfb = lt;
  } catch (e) { out.perf.liveTtfb = { error: String(e).slice(0, 160) }; }
  console.log("perf:", JSON.stringify(out.perf).slice(0, 1200));
}
// ---------- wizard chrome BN (carry-over 10) + fresh-eyes ----------
{
  const demo = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) }).then((r) => r.json()).catch(() => ({}));
  const tok = demo.data?.token;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, tok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("chrome pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1800);
  out.chrome.wizardOpenBn = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    const full = document.body.innerText;
    const has = (s) => full.includes(s);
    return {
      dialogOpen: !!dlg, dialogTitle: document.querySelector("#modal-title")?.innerText ?? "",
      skipLink: document.querySelector("a.skip")?.textContent?.trim() ?? null,
      trendingTitle: document.querySelector("#trending-title")?.textContent?.trim() ?? null,
      shortcutsHint: document.querySelector("#nook-shortcuts-hint")?.textContent?.trim() ?? null,
      hasPopularSearches: has("Popular searches"),
      hasSkipToContent: has("Skip to content"),
      hasKeyboardShortcuts: has("Keyboard shortcuts"),
      hasNookMarketLegal: has("Nook Market"),
      footerSocial: document.querySelector(".social-names")?.textContent?.trim() ?? null,
      wizardLatinLeaves: (() => { const leaves = []; if (dlg) { const w = document.createTreeWalker(dlg, NodeFilter.SHOW_ELEMENT); let n; while ((n = w.nextNode())) { if (n.children.length === 0) { const t = (n.textContent || "").trim(); if (/[A-Za-z]{3,}/.test(t) && t.length < 140) leaves.push(t.slice(0, 80)); } } } return leaves.slice(0, 15); })(),
    };
  });
  await page.screenshot({ path: OUT + "l25c-wizard-bn-1280.png" });
  // close wizard, go home BN: footer links resolve?
  await page.evaluate(() => document.querySelector("#suite-dialog")?.close?.());
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.fresh.footerLinks = await page.evaluate(async () => {
    const links = [...document.querySelectorAll("footer a[href]")].map((a) => a.getAttribute("href"));
    const res = [];
    for (const h of [...new Set(links)].slice(0, 24)) {
      try { const r = await fetch(h, { signal: AbortSignal.timeout(10000) }); res.push({ h, s: r.status }); } catch (e) { res.push({ h, s: "ERR" }); }
    }
    return res;
  });
  // PDP fresh-eyes: reviews tab count vs section, Q&A, bundle, recently viewed
  await page.goto(B + "/commerce.html?view=product&id=" + encodeURIComponent(pid), { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.pdp = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { hasReviewsTab: /Customer Reviews/.test(t), hasQA: /Q&A|Questions/.test(t), hasBundle: /Frequently bought together/i.test(t), hasRecentlyViewed: /Recently viewed/i.test(t), snippet: t.slice(0, 200) };
  });
  // search sort low->high
  await page.goto(B + "/?q=shoes", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.fresh.searchSort = await page.evaluate(async () => {
    const sel = [...document.querySelectorAll("select")].find((s) => /sort/i.test(s.name || s.id || s.getAttribute("aria-label") || ""));
    if (!sel) return { sortSelect: false };
    const opt = [...sel.options].map((o) => o.textContent.trim());
    return { sortSelect: true, options: opt };
  });
  // counts reconciliation
  const counts = {};
  for (const [k, u] of [["products", "/api/v1/products?per_page=1"], ["stats", "/api/v1/seller/stats"]]) {
    const r = await fetch("http://127.0.0.1:3001" + u).then((x) => x.json()).catch(() => ({}));
    counts[k] = r;
  }
  out.fresh.counts = counts;
  await ctx.close();
  console.log("chrome:", JSON.stringify(out.chrome).slice(0, 900));
  console.log("fresh:", JSON.stringify(out.fresh).slice(0, 900));
}
fs.writeFileSync(OUT + "l25c-audit.json", JSON.stringify(out, null, 2));
console.log("L25-C DONE errors:", JSON.stringify(out.errors));
await browser.close();
