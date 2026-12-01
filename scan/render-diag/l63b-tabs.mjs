// L63-B: Seller Center tab sweep at 1280px AND 390px — render + horizontal overflow.
// All 38 sidebar tabs + key sub-tabs, EN; BN spot-check on 4 tabs. Demo seller
// via API token (addInitScript), real Chromium headless_shell-1148, local :3000.
// Writes l63b-tabs.json. No source edits, no push.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const TABS = [
  ["overview", ""], ["notifications", ""], ["products", ""], ["inventory", ""],
  ["orders", ""], ["returns", ""], ["returns-disputes", "sub=disputes"],
  ["drafts", ""], ["abandoned", ""], ["messages", ""], ["customers", ""],
  ["reviews", ""], ["qa", ""], ["analytics", ""], ["promotions", ""],
  ["promotions-coupons", "sub=coupons"], ["promotions-sale", "sub=sale"],
  ["promotions-bundles", "sub=bundles"], ["promotions-campaigns", "sub=campaigns"],
  ["promotions-follow", "sub=follow"], ["promotions-coins", "sub=coins"],
  ["marketing", ""], ["discounts", ""], ["campaigns", ""], ["affiliate", ""],
  ["store-profile", ""], ["verification", ""], ["store-categories", ""],
  ["collections", ""], ["content", ""], ["markets", ""], ["finances", ""], ["shipping", ""],
  ["payments", ""], ["performance", ""], ["staff", ""], ["domains", ""], ["settings", ""],
  ["online-store", ""], ["pos", ""], ["b2b", ""], ["apps", ""],
  ["guides", ""], ["ds-centre", ""], ["ds-centre-find", "sub=find"],
  ["ds-centre-analysis", "sub=analysis"], ["developer", ""],
];
const out = { loop: 63, lane: "l63b-tabs", tabs: [], bnSpot: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: width === 1280 ? 900 : 844 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("pageerror: " + String(e).split("\n")[0].slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("Failed to load resource")) errs.push("console: " + m.text().slice(0, 150)); });
  for (const [name, extra] of TABS) {
    const baseTab = name.startsWith("promotions") ? "promotions" : name.startsWith("ds-centre") ? "ds-centre" : name.startsWith("returns") ? "returns" : name;
    const url = `${BASE}/commerce.html?view=seller&tab=${baseTab}${extra ? "&" + extra : ""}`;
    errs.length = 0;
    try { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(3000); }
    catch (e) { out.tabs.push({ tab: name, width, status: "FAIL", detail: "goto: " + String(e).split("\n")[0] }); continue; }
    const info = await page.evaluate(() => {
      const main = document.querySelector("#suite-main");
      const h1 = main?.querySelector("h1")?.textContent?.trim() ?? "";
      return {
        sw: document.documentElement.scrollWidth, iw: window.innerWidth,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        mainLen: (main?.innerText ?? "").length, h1,
        blank: /loading\.\.\.|no .* yet/i.test(main?.innerText ?? "") ? (main.innerText.slice(0, 80)) : null,
      };
    });
    out.tabs.push({ tab: name, width, status: (info.overflow || errs.length) ? "FAIL" : "ok", ...info, errors: [...errs] });
    if (info.overflow || errs.length) console.log(`FAIL ${name} @${width}: overflow=${info.overflow} errs=${JSON.stringify(errs)}`);
  }
  await ctx.close();
}
// BN spot-check: 4 tabs x 2 widths
for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: width === 1280 ? 900 : 844 } });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "bn"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 120)));
  for (const tab of ["overview", "products", "orders", "verification"]) {
    errs.length = 0;
    await page.goto(`${BASE}/commerce.html?view=seller&tab=${tab}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const info = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, mainLen: (document.querySelector("#suite-main")?.innerText ?? "").length }));
    out.bnSpot.push({ tab, width, ...info, errors: [...errs] });
  }
  await ctx.close();
}
await browser.close();
writeFileSync(DIR + "l63b-tabs.json", JSON.stringify(out, null, 2));
const fails = out.tabs.filter((t) => t.status !== "ok");
const bnFails = out.bnSpot.filter((t) => t.overflow || t.errors.length);
console.log(`L63-B tabs done: ${out.tabs.length} loads, ${fails.length} FAIL; BN spot ${out.bnSpot.length} loads, ${bnFails.length} FAIL`);
console.log("fails:", JSON.stringify(fails.slice(0, 10)));
console.log("bnFails:", JSON.stringify(bnFails.slice(0, 10)));
