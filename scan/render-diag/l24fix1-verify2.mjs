// L24 F1 post-fix verification (mine — l24fix1-verify2): affiliate race with
// varied fill timings (logged-in buyer), wholesale BN h2s + overflow + Search
// leak, logo, PDP review counts, tracking empty-number fix, account buttons
// @1280 incl. payment, mini regression sweep. Buyer l24f1-buyer@nook.test
// (token via API login). NOTE: parallel F1 worker independently verified
// affiliate/wholesale/logo in l24fix1-verify.json (19:45) — this re-runs
// them with different fill timings as a second check.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const D = "/home/hatch/workspace/nook/scan/render-diag";
const SPYKAR = "00a854be-6820-46db-b84c-54d3145599dd";
const BOW = "1597f9bb-5257-4062-9cf6-ce4c7ae8a21a";
const O1 = "d605d9ce-9295-4bc4-8012-0ee237432a14"; // carrier-only
const O2 = "e7b7a072-dfad-4744-81cd-2e397b446b93"; // with L24F1TRK001
const out = {};
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || "GET", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}
const lg = await api("/auth/login", "POST", { email: "l24f1-buyer@nook.test", password: "L24f1Buyer!1" });
const token = (lg.json.data && lg.json.data.token) || lg.json.token;
console.log("buyer login", lg.status, "hasToken", !!token);
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function newCtx(w, lang, tok) {
  const ctx = await browser.newContext({ viewport: { width: w, height: w < 500 ? 844 : 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await p.goto(B + "/", { waitUntil: "domcontentloaded" });
  await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-bf-modal", "1"); if (l) localStorage.setItem("nook-market-store-language", l); } catch (e) {} }, [tok || null, lang || null]);
  return { ctx, p, errs };
}

// --- 1. Affiliate race: logged-in buyer, fill at controlled times, sample to 8s ---
const FIVE = ["ব্যবসায়িক সুবিধা", "সেরা বিক্রেতাদের পছন্দ", "বাল্ক সেভার হাব", "আপনার জন্য বাছাই করা", "বাল্কে উপলব্ধ পণ্য"];
for (const [run, width, fillAt] of [[1, 1280, 1200], [2, 1280, 1800], [3, 1280, 2800], [4, 390, 1500]]) {
  const { ctx, p, errs } = await newCtx(width, null, token);
  const t0 = Date.now();
  await p.goto(B + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await p.waitForSelector('form[data-pkf-form="affiliate"] input[name="name"]', { timeout: 15000 });
  const wait = fillAt - (Date.now() - t0);
  if (wait > 0) await sleep(wait);
  await p.fill('input[name="name"]', "L24F1 Tester");
  await p.fill('input[name="email"]', "l24f1-aff@nook.test");
  const filledAt = Date.now() - t0;
  const samples = {};
  while (Date.now() - t0 < 8000) {
    await sleep(500);
    const t = Date.now() - t0;
    samples["t" + Math.round(t)] = await p.evaluate(() => {
      const f = document.querySelector('form[data-pkf-form="affiliate"]');
      return f ? { name: f.querySelector('input[name="name"]')?.value ?? null, email: f.querySelector('input[name="email"]')?.value ?? null, focus: document.activeElement?.getAttribute?.("name") ?? null } : null;
    });
  }
  const wiped = Object.values(samples).some((s) => s && (s.name !== "L24F1 Tester" || s.email !== "l24f1-aff@nook.test"));
  const focusHeld = Object.values(samples).some((s) => s?.focus === "email");
  out[`affiliate-run${run}`] = { width, filledAtMs: filledAt, wiped, focusHeldAtSomeSample: focusHeld, last: samples[Object.keys(samples).pop()], pageErrors: errs };
  console.log(`affiliate run${run} @${width} filledAt=${filledAt} wiped=${wiped} focusHeld=${focusHeld} last=${JSON.stringify(samples[Object.keys(samples).pop()])} errs=${JSON.stringify(errs)}`);
  if (run === 1) await p.screenshot({ path: `${D}/l24fix1-affiliate-after-1280.png` });
  await ctx.close();
}

// --- 2/3/5. Wholesale ---
async function wholesaleProbe(lang, width, tag) {
  const { ctx, p, errs } = await newCtx(width, lang, null);
  await p.goto(B + "/commerce.html?view=wholesale", { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(5000);
  const r = await p.evaluate(() => {
    const h2s = [...document.querySelectorAll("#suite-main h2")].map((h) => h.textContent.trim());
    const searchLits = [...document.querySelectorAll("#suite-main *")].filter((el) => el.children.length === 0 && el.textContent.trim() === "Search").map((el) => el.tagName + "." + String(el.className).split(" ")[0]);
    const bulk = document.querySelector("#bulk-filter");
    const br = bulk ? bulk.getBoundingClientRect() : null;
    return { h2s, searchLits, sw: document.documentElement.scrollWidth, iw: window.innerWidth, bulkRight: br ? Math.round(br.right * 10) / 10 : null };
  });
  out[`wholesale-${tag}`] = { ...r, pageErrors: errs };
  console.log(`wholesale ${tag}: sw=${r.sw} iw=${r.iw} bulkRight=${r.bulkRight} h2s5=${JSON.stringify(["Business benefits", "Top seller picks", "Bulk saver hub", "Picked for you", "Products available in bulk"].map((en, i) => r.h2s.includes(lang === "bn" ? FIVE[i] : en)))} searchLit=${JSON.stringify(r.searchLits)} errs=${JSON.stringify(errs)}`);
  if (tag === "bn-390") await p.screenshot({ path: `${D}/l24fix1-wholesale-bn-390-after.png` });
  await ctx.close();
}
await wholesaleProbe("bn", 1280, "bn-1280");
await wholesaleProbe("bn", 390, "bn-390");
await wholesaleProbe(null, 390, "en-390");

// --- 4. Logo ---
for (const w of [1280, 390]) {
  const { ctx, p } = await newCtx(w, null, null);
  await p.goto(B + "/", { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(4000);
  const h = await p.evaluate(() => { const el = document.querySelector(".market-logo"); const r = el.getBoundingClientRect(); return Math.round(r.height * 10) / 10; });
  out[`logo-${w}`] = h;
  console.log(`logo @${w}: h=${h}`);
  await ctx.close();
}

// --- 6. PDP review counts ---
async function pdpProbe(id, name) {
  const { ctx, p, errs } = await newCtx(1280, null, null);
  await p.goto(B + `/commerce.html?view=product&id=${id}`, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(5000);
  const before = await p.evaluate(() => {
    const tab = [...document.querySelectorAll("#product-tabs [data-do='product-tab'], #product-tabs button, #product-tabs a")].map((el) => el.textContent.trim()).find((t) => /Review/i.test(t)) ?? null;
    const ov = [...document.querySelectorAll(".pdp-info li, .pdp-info p, #suite-main li")].map((el) => el.textContent.trim()).find((t) => /from \d+ review/i.test(t)) ?? null;
    return { tab, overviewBullet: ov };
  });
  await p.evaluate(() => { [...document.querySelectorAll("[data-do='product-tab']")].find((el) => /review/i.test(el.textContent))?.click(); });
  await p.waitForTimeout(2500);
  const after = await p.evaluate(() => ({
    hist: document.querySelector(".hist-summary")?.innerText.replace(/\n/g, " ") ?? null,
    allBtn: [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).find((t) => /^All \(\d+\)/.test(t)) ?? null,
  }));
  const apiRes = await (await fetch(`${B}/api/v1/products/${id}/reviews`)).json();
  out[`pdp-${name}`] = { before, after, apiTotal: apiRes.total, pageErrors: errs };
  console.log(`pdp ${name}: tab=${JSON.stringify(before.tab)} ov=${JSON.stringify(before.overviewBullet)} hist=${JSON.stringify(after.hist)} all=${JSON.stringify(after.allBtn)} apiTotal=${apiRes.total}`);
  await p.screenshot({ path: `${D}/l24fix1-pdp-${name}-reviews-after-1280.png` });
  await ctx.close();
}
await pdpProbe(SPYKAR, "spykar");
await pdpProbe(BOW, "bow");

// --- NEW P2 tracking ---
for (const [oid, tag] of [[O1, "carrier-only"], [O2, "with-number"]]) {
  const { ctx, p, errs } = await newCtx(1280, null, token);
  await p.goto(B + "/commerce.html?view=order&id=" + oid, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(4000);
  const detailLine = await p.evaluate(() => {
    const txt = document.body.innerText;
    return { trackingLine: txt.split("\n").find((l) => /tracking/i.test(l) && !/— tracking:/i.test(l)) ?? null, honestEmpty: txt.includes("No tracking number has been added for this order yet.") };
  });
  await p.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^track order/i.test(x.textContent.trim())); if (b) b.click(); });
  await p.waitForTimeout(2500);
  const modal = await p.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return "no-modal"; const t = d.innerText; return { text: t.replace(/\n/g, " | ").slice(0, 400), hasCopy: /Copy tracking number/.test(t), has17: /17TRACK/.test(t), hasEmptyTracking: /Tracking number:\s*·/.test(t), honestEmpty: t.includes("No tracking number has been added for this order yet.") }; });
  out[`track-${tag}`] = { detailLine, modal, pageErrors: errs };
  console.log(`track ${tag}: detail=${JSON.stringify(detailLine)} modal=${JSON.stringify(modal)}`);
  await p.screenshot({ path: `${D}/l24fix1-track-${tag}-after-1280.png` });
  await ctx.close();
}

// --- NEW P3 account buttons @1280 (+390 spot check) ---
{
  const { ctx, p } = await newCtx(1280, null, token);
  for (const tab of ["overview", "coins", "coupons", "payment", "settings", "profile", "addresses"]) {
    await p.goto(B + "/commerce.html?view=account&tab=" + tab, { waitUntil: "domcontentloaded" });
    await p.waitForTimeout(3500);
    const small = await p.evaluate(() => [...document.querySelectorAll("#suite-main button")].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((b) => ({ h: Math.round(b.getBoundingClientRect().height * 10) / 10, t: b.textContent.trim().slice(0, 36) })));
    const heights = await p.evaluate(() => [...document.querySelectorAll("#suite-main button")].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((b) => Math.round(b.getBoundingClientRect().height)).slice(0, 12));
    out[`account-1280-${tab}`] = { small, sampleHeights: heights };
    console.log(`account-1280 ${tab}: small(<44)=${JSON.stringify(small)} heights=${JSON.stringify(heights)}`);
  }
  await ctx.close();
  const c390 = await newCtx(390, null, token);
  await c390.p.goto(B + "/commerce.html?view=account&tab=coins", { waitUntil: "domcontentloaded" });
  await c390.p.waitForTimeout(3500);
  const small390 = await c390.p.evaluate(() => [...document.querySelectorAll("#suite-main button")].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((b) => ({ h: Math.round(b.getBoundingClientRect().height * 10) / 10, t: b.textContent.trim().slice(0, 36) })));
  out["account-390-coins"] = small390;
  console.log(`account-390 coins: small(<44)=${JSON.stringify(small390)}`);
  await c390.ctx.close();
}

// --- Mini regression sweep (42->44 base rule blast radius) ---
for (const [name, url] of [["home", "/"], ["search", "/?q=shirt"], ["deals", "/?department=deals#catalogue"], ["cart", "/commerce.html?view=cart"], ["help", "/commerce.html?view=help"], ["seller-loggedout", "/commerce.html?view=seller"]]) {
  const { ctx, p, errs } = await newCtx(1280, null, null);
  await p.goto(B + url, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(4000);
  const r = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, h1: document.querySelector("h1")?.textContent?.slice(0, 50) ?? null }));
  out[`sweep-${name}`] = { ...r, pageErrors: errs };
  console.log(`sweep ${name}: sw=${r.sw} iw=${r.iw} errs=${JSON.stringify(errs)}`);
  await ctx.close();
}
fs.writeFileSync(`${D}/l24fix1-verify2.json`, JSON.stringify(out, null, 2));
console.log("wrote l24fix1-verify2.json (buyer NOT deleted here — cleanup step follows)");
await browser.close();
