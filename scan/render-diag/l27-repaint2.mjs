// L27 repaint follow-up: actually perform the live EN->BN switch (the first probe
// only opened the language panel). Click the header language button, then the
// Bengali option inside the panel, and record what re-renders and when.
// Read-only probe, real Chromium, local :3000.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "repaint2", errors: [], liveSwitch: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
await ctx.addInitScript(() => {
  window.__muts = [];
  window.__t0 = performance.now();
  window.__stopObs = () => window.__muts;
  const obs = new MutationObserver((recs) => {
    const t = Math.round(performance.now() - window.__t0);
    for (const r of recs) {
      const tgt = r.target.nodeType === 3 ? (r.target.parentElement?.tagName + "." + (r.target.parentElement?.className || "")) : (r.target.tagName + "." + (typeof r.target.className === "string" ? r.target.className : ""));
      window.__muts.push({ t, type: r.type, target: String(tgt).slice(0, 80), added: r.addedNodes?.length || 0, removed: r.removedNodes?.length || 0 });
    }
  });
  const attach = () => {
    if (document.documentElement) obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
    else document.addEventListener("DOMContentLoaded", attach, { once: true });
  };
  attach();
  window.__resetObs = () => { window.__muts = []; window.__t0 = performance.now(); };
});
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
await sleep(6000);
const before = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 90));
await page.evaluate(() => window.__resetObs());
const clicked = await page.evaluate(() => {
  const langBtn = [...document.querySelectorAll("button")].find((b) => /EN · BDT/.test(b.innerText || ""));
  if (!langBtn) return { langBtn: false };
  langBtn.click();
  return { langBtn: true };
});
await sleep(1200);
const panelOpts = await page.evaluate(() => [...document.querySelectorAll(".language-panel button, [class*='language-panel'] button")].map((b) => (b.innerText || "").trim()).slice(0, 8));
const switched = await page.evaluate(() => {
  const opt = [...document.querySelectorAll("button")].find((b) => /বাংলা/.test(b.innerText || ""));
  if (!opt) return { bnOption: false };
  opt.click();
  return { bnOption: true, label: opt.innerText.trim() };
});
await sleep(5000);
const after = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 90));
const muts = await page.evaluate(() => window.__stopObs());
const buckets = {};
for (const m of muts) { const b = Math.floor(m.t / 500) * 500; buckets[b] = (buckets[b] || 0) + 1; }
const latinAfter = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  return [...new Set((t.match(/[A-Za-z][A-Za-z &'\-]{3,}/g) || []).map((s) => s.trim()))].slice(0, 15);
});
out.liveSwitch = { before, clicked, panelOpts, switched, after, totalMutations: muts.length, mutationBuckets500ms: buckets, lateMutations: muts.filter((m) => m.t > 1000).slice(0, 20), latinWordsAfterSwitch: latinAfter };
await ctx.close();
await browser.close();
fs.writeFileSync(OUT + "l27-repaint2.json", JSON.stringify(out, null, 2));
console.log("L27-REPAINT2 done.");
console.log(JSON.stringify(out.liveSwitch, null, 1).slice(0, 2200));
console.log("pageerrors:", out.errors.length);
