// L26-B follow-up: (1) coupon Delete confirm via UI-created coupon (L26-B run-1
// used a wrong API body -> 422, probe void), (2) headline re-probe with the real
// Save button, (3) reply-time BN select dump, (4) dialog close X @1280 logged-out.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 26, lane: "B-follow", errors: {}, couponDelete: {}, headline: {}, replyBn: {}, closeX: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
async function sellerCtx(w = 1280, lang = "en") {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => (out.errors.pageerror = (out.errors.pageerror || []).concat(String(e).slice(0, 120))));
  return { ctx, page };
}
const dlgInfo = async (page) => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300) };
});

// (1) coupon delete via UI
{
  const { ctx, page } = await sellerCtx();
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L26F" + String(Math.floor(Math.random() * 900 + 100));
  const created = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /create coupon/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1200);
  let createdOk = false;
  if (created) {
    const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
    await f("code", code); await f("percent", "10");
    const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save|create/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(3000);
    createdOk = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    out.couponDelete.create = { clicked: created, save, code, inApi: createdOk };
  }
  if (createdOk) {
    const del = await page.evaluate((cd) => {
      const rows = [...document.querySelectorAll("#suite-main table tr")];
      const row = rows.find((r) => r.innerText.includes(cd));
      if (!row) return { found: false };
      const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
      if (!b) return { found: true, btn: false };
      b.click(); return { found: true, btn: true };
    }, code);
    await sleep(1500);
    const modal = await dlgInfo(page);
    const stillBefore = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    const dismissed = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return false; const b = [...d.querySelectorAll("button")].find((x) => /cancel/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(1200);
    const stillAfterDismiss = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    await page.evaluate((cd) => { const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(cd)); const b = row && [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || "")); b?.click(); }, code);
    await sleep(1500);
    const confirmed = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return { modal: false }; const b = [...d.querySelectorAll("button")].find((x) => /delete coupon|confirm/i.test(x.innerText || "")); if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null }; });
    await sleep(2000);
    const gone = !JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
    out.couponDelete.verify = { ...del, nativeDialogs: dialogs, modal, stillBeforeConfirm: stillBefore, dismissed, stillAfterDismiss, confirmed, goneAfterConfirm: gone };
  }
  await ctx.close();
}

// (2) headline with real Save button
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const btns = await page.evaluate(() => [...document.querySelectorAll("#suite-main button")].map((b) => (b.innerText || "").trim()).filter(Boolean).slice(0, 20));
  const saved = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    if (!inp) return { found: false };
    inp.value = "L26F Headline Test"; inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true }));
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /save/i.test(x.innerText || ""));
    if (b) { b.click(); return { found: true, btn: b.innerText.trim() }; } return { found: true, btn: null };
  });
  await sleep(2500);
  const afterSave = await page.evaluate(() => ({ value: document.querySelector("#suite-main input[name='headline']")?.value ?? null, toast: document.querySelector("#suite-toast")?.innerText?.slice(0, 120) ?? "" }));
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3000);
  const afterReload = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  const lsKey = await page.evaluate(() => { try { return JSON.parse(localStorage.getItem("nook-market-seller-store") || "{}").headline ?? null; } catch (e) { return "parse-error"; } });
  // restore blank
  await page.evaluate(() => { const inp = document.querySelector("#suite-main input[name='headline']"); if (inp) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true })); const b = [...document.querySelectorAll("#suite-main button")].find((x) => /save/i.test(x.innerText || "")); b?.click(); } });
  await sleep(1500);
  const afterClear = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  out.headline = { buttons: btns, saved, afterSave, afterReload, localStorageHeadline: lsKey, afterClear };
  await ctx.close();
}

// (3) reply-time BN select dump
{
  const { ctx, page } = await sellerCtx(1280, "bn");
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.replyBn = await page.evaluate(() => {
    const sels = [...document.querySelectorAll("#suite-main select")].map((s) => ({ name: s.name, options: [...s.options].map((o) => o.text) }));
    return sels;
  });
  await ctx.close();
}

// (4) close X @1280 logged-out auth dialog
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.closeX = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dialogOpen: false };
    const x = d.querySelector(".icon-button");
    if (!x) return { dialogOpen: true, closeBtn: null };
    const r = x.getBoundingClientRect();
    return { dialogOpen: true, closeBtn: { w: Math.round(r.width), h: Math.round(r.height) } };
  });
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l26b-follow.json", JSON.stringify(out, null, 2));
console.log("L26-B-follow done.");
console.log("couponDelete:", JSON.stringify(out.couponDelete).slice(0, 700));
console.log("headline:", JSON.stringify(out.headline));
console.log("replyBn:", JSON.stringify(out.replyBn));
console.log("closeX:", JSON.stringify(out.closeX));
