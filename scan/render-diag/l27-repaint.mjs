// L27 carry-over #2: affiliate repaint probe — one more attempt to identify what
// triggers the late repaint (L24 saw ~500ms). Records MutationObserver batches with
// timestamps, text snapshots every 250ms for 10s, and late network responses, on:
// (a) cold EN load of /commerce.html?view=affiliate, (b) live EN->BN switch via the
// in-page language control, (c) fresh BN load for comparison.
// Real Chromium (headless_shell-1148), local :3000. Read-only probe, no changes.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "repaint-probe", errors: [], coldEn: {}, liveSwitch: {}, freshBn: {} };
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const installObserver = () => {
  window.__muts = [];
  window.__t0 = performance.now();
  window.__obsAttached = false;
  const obs = new MutationObserver((recs) => {
    const t = Math.round(performance.now() - window.__t0);
    for (const r of recs) {
      const tgt = r.target.nodeType === 3 ? (r.target.parentElement?.tagName + "." + (r.target.parentElement?.className || "")) : (r.target.tagName + "." + (typeof r.target.className === "string" ? r.target.className : ""));
      window.__muts.push({ t, type: r.type, target: String(tgt).slice(0, 90), added: r.addedNodes?.length || 0, removed: r.removedNodes?.length || 0, attr: r.attributeName || null });
    }
  });
  window.__stopObs = () => { try { obs.disconnect(); } catch (e) {} return window.__muts; };
  const attach = () => {
    try {
      if (document.documentElement) { obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true }); window.__obsAttached = true; }
      else document.addEventListener("DOMContentLoaded", attach, { once: true });
    } catch (e) { window.__obsError = String(e).slice(0, 120); }
  };
  attach();
};
async function snapshotSeries(page, msTotal = 10000, step = 250) {
  const snaps = [];
  const t0 = Date.now();
  while (Date.now() - t0 < msTotal) {
    const s = await page.evaluate(() => {
      const m = document.querySelector("#suite-main");
      return { t: Math.round(performance.now()), len: (m?.innerText ?? "").length, head: (m?.innerText ?? "").slice(0, 120) };
    });
    snaps.push(s);
    await sleep(step);
  }
  // collapse to change points
  const changes = [];
  for (let i = 1; i < snaps.length; i++) {
    if (snaps[i].len !== snaps[i - 1].len || snaps[i].head !== snaps[i - 1].head) changes.push({ atMs: snaps[i].t, prevLen: snaps[i - 1].len, len: snaps[i].len, head: snaps[i].head });
  }
  return { snaps: snaps.length, changes };
}
async function newCtx(lang) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ l }) => { try { localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { l: lang });
  await ctx.addInitScript(installObserver);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
// (a) cold EN load
{
  const { ctx, page } = await newCtx("en");
  const lateReqs = [];
  page.on("response", (r) => { const t = Math.round(performance.now()); if (t > 300) lateReqs.push({ t, url: r.url().slice(0, 110), status: r.status() }); });
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  const series = await snapshotSeries(page, 10000, 250);
  const muts = await page.evaluate(() => window.__stopObs());
  // bucket mutations by 500ms window after DCL
  const buckets = {};
  for (const m of muts) { const b = Math.floor(m.t / 500) * 500; buckets[b] = (buckets[b] || 0) + 1; }
  const lateMuts = muts.filter((m) => m.t > 1000).slice(0, 25);
  out.coldEn = { snapshots: series.snaps, textChanges: series.changes, mutationBuckets500ms: buckets, totalMutations: muts.length, lateMutations: lateMuts, lateResponses: lateReqs.slice(0, 15) };
  await ctx.close();
}
// (b) live EN -> BN switch in-page
{
  const { ctx, page } = await newCtx("en");
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await sleep(5000);
  const before = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 100));
  // re-arm observer for the switch
  await page.evaluate(installObserver);
  const switched = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button, a, select")];
    const langBtn = btns.find((b) => /^(EN|BN|বাংলা|English)$/i.test((b.innerText || "").trim()) || /language/i.test(b.getAttribute("aria-label") || ""));
    if (langBtn) { langBtn.click(); return { clicked: (langBtn.innerText || "").trim() }; }
    // fallback: header language select
    const sel = document.querySelector("select");
    if (sel) { sel.value = "bn"; sel.dispatchEvent(new Event("change", { bubbles: true })); return { clicked: "select-bn" }; }
    try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {}
    return { clicked: null, fallback: "localStorage-only (no UI control found)" };
  });
  await sleep(6000);
  const after = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 100));
  const muts = await page.evaluate(() => window.__stopObs());
  const buckets = {};
  for (const m of muts) { const b = Math.floor(m.t / 500) * 500; buckets[b] = (buckets[b] || 0) + 1; }
  out.liveSwitch = { before, switched, after, totalMutations: muts.length, mutationBuckets500ms: buckets, sampleMutations: muts.slice(0, 20) };
  await ctx.close();
}
// (c) fresh BN load for comparison
{
  const { ctx, page } = await newCtx("bn");
  await page.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  const series = await snapshotSeries(page, 6000, 250);
  const muts = await page.evaluate(() => window.__stopObs());
  const buckets = {};
  for (const m of muts) { const b = Math.floor(m.t / 500) * 500; buckets[b] = (buckets[b] || 0) + 1; }
  out.freshBn = { snapshots: series.snaps, textChanges: series.changes, mutationBuckets500ms: buckets, totalMutations: muts.length };
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l27-repaint.json", JSON.stringify(out, null, 2));
console.log("L27-REPAINT done.");
console.log("coldEn textChanges:", JSON.stringify(out.coldEn.textChanges));
console.log("coldEn buckets:", JSON.stringify(out.coldEn.mutationBuckets500ms), "total:", out.coldEn.totalMutations);
console.log("coldEn lateMutations:", JSON.stringify(out.coldEn.lateMutations).slice(0, 900));
console.log("coldEn lateResponses:", JSON.stringify(out.coldEn.lateResponses));
console.log("liveSwitch:", JSON.stringify(out.liveSwitch).slice(0, 900));
console.log("freshBn textChanges:", JSON.stringify(out.freshBn.textChanges), "buckets:", JSON.stringify(out.freshBn.mutationBuckets500ms));
console.log("pageerrors:", out.errors.length);
