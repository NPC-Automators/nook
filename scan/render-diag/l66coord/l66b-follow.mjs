// L27-FIX follow-up re-confirm (correct probes only — L66-B main-probe artifacts NOT repeated):
// (1) Headline persists: demo seller -> store-profile form[data-form="seller-store-profile"]
//     -> type headline -> click THAT form's own Save button ("Save store profile") ->
//     check input value immediately, after 3s, and after full reload. (L66-B used /^save$/i
//     which never matches "Save store profile" -> saved:false artifact.)
// (2) Reply-time BN: CLEAN BN context — fresh page load with lang=bn set via addInitScript
//     BEFORE any load, not an in-page language switch (L66-B read English after switching
//     localStorage in-page). Reply select options must be Bengali.
// (3) Coupon Delete confirmation: create coupon via the seller UI (L66-B API create 422'd on
//     a wrong body), click Delete -> confirmation modal appears (no native dialog) ->
//     close via dialog x keeps the coupon -> Delete again -> confirm -> coupon gone.
// Real Chromium (headless_shell-1148), local :3000. Demo seller only; coupon deleted via
// real UI confirm; headline cleared after. No source edits, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "l66b-follow", errors: [], headline: {}, replyBn: {}, couponDelete: {} , dealsEn: {}, singularEn: {}};
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
async function sellerCtx(w = 1280, lang = "en") {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: STOK, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const dlgInfo = async (page) => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300), buttons: [...d.querySelectorAll("button")].map((b) => (b.innerText || "").trim()).filter(Boolean) };
});
const couponInApi = async (code) => JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);

// ---------- (1) headline persists, correct Save button ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const formProbe = await page.evaluate(() => {
    const form = document.querySelector("form[data-form='seller-store-profile']");
    if (!form) return { formFound: false };
    const inp = form.querySelector("input[name='headline']");
    const btn = form.querySelector("button");
    return { formFound: true, inputFound: !!inp, saveBtnText: btn ? (btn.innerText || "").trim() : null, saveBtnClass: btn?.className ?? null };
  });
  const typed = await page.evaluate(() => {
    const inp = document.querySelector("form[data-form='seller-store-profile'] input[name='headline']");
    if (!inp) return { found: false };
    inp.value = "L66FIX Headline Test";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    const btn = document.querySelector("form[data-form='seller-store-profile'] button");
    if (!btn) return { found: true, btn: null };
    btn.click();
    return { found: true, btn: (btn.innerText || "").trim() };
  });
  const immediate = await page.evaluate(() => document.querySelector("form[data-form='seller-store-profile'] input[name='headline']")?.value ?? null);
  await sleep(3000);
  const after3s = await page.evaluate(() => ({
    value: document.querySelector("form[data-form='seller-store-profile'] input[name='headline']")?.value ?? null,
    toast: document.querySelector("#suite-toast")?.innerText?.slice(0, 120) ?? "",
    lsHeadline: (() => { try { return JSON.parse(localStorage.getItem("nook-market-seller-store") || "{}").headline ?? null; } catch (e) { return "parse-error"; } })(),
  }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3000);
  const afterReload = await page.evaluate(() => ({
    value: document.querySelector("form[data-form='seller-store-profile'] input[name='headline']")?.value ?? null,
    lsHeadline: (() => { try { return JSON.parse(localStorage.getItem("nook-market-seller-store") || "{}").headline ?? null; } catch (e) { return "parse-error"; } })(),
  }));
  // restore blank (tidy; context is discarded anyway)
  await page.evaluate(() => {
    const inp = document.querySelector("form[data-form='seller-store-profile'] input[name='headline']");
    if (inp) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true })); }
    document.querySelector("form[data-form='seller-store-profile'] button")?.click();
  });
  await sleep(1500);
  const afterClear = await page.evaluate(() => document.querySelector("form[data-form='seller-store-profile'] input[name='headline']")?.value ?? null);
  out.headline = { ...formProbe, typed, immediate, after3s, afterReload, afterClear };
  await ctx.close();
}

// ---------- (2) reply-time BN, clean BN context ----------
{
  const { ctx, page } = await sellerCtx(1280, "bn");
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.replyBn = await page.evaluate(() => {
    const sels = [...document.querySelectorAll("#suite-main select")].map((s) => ({ name: s.name, options: [...s.options].map((o) => o.text) }));
    const reply = sels.find((s) => s.name === "reply");
    return { allSelects: sels, replyOptions: reply ? reply.options : null };
  });
  await ctx.close();
}

// ---------- (3) coupon Delete confirmation via UI ----------
{
  const { ctx, page } = await sellerCtx();
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L66FX" + String(Math.floor(Math.random() * 900 + 100));
  const created = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /create coupon/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1200);
  let createdOk = false;
  if (created) {
    const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
    await f("code", code); await f("percent", "10");
    const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save|create/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(3000);
    createdOk = await couponInApi(code);
    out.couponDelete.create = { clicked: created, save, code, inApi: createdOk };
  } else {
    out.couponDelete.create = { clicked: false, code, inApi: false };
  }
  if (createdOk) {
    const clickDeleteRow = () => page.evaluate((cd) => {
      const rows = [...document.querySelectorAll("#suite-main table tr")];
      const row = rows.find((r) => r.innerText.includes(cd));
      if (!row) return { found: false };
      const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
      if (!b) return { found: true, btn: false };
      b.click(); return { found: true, btn: true };
    }, code);
    const del = await clickDeleteRow();
    await sleep(1500);
    const modal = await dlgInfo(page);
    const stillBefore = await couponInApi(code);
    // cancel path: the confirm modal has NO Cancel button (only the dialog x) — close via x
    const closedVia = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      if (!d) return "no-modal-open";
      const x = d.querySelector(".icon-button");
      if (x) { x.click(); return "icon-button-x"; }
      return "no-x-button";
    });
    await sleep(1200);
    const modalAfterClose = await dlgInfo(page);
    const stillAfterCancel = await couponInApi(code);
    // now confirm the delete for real
    const del2 = await clickDeleteRow();
    await sleep(1500);
    const modal2 = await dlgInfo(page);
    const confirmed = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      if (!d) return { modal: false };
      const b = [...d.querySelectorAll("button")].find((x) => /delete coupon|confirm/i.test(x.innerText || ""));
      if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; }
      return { modal: true, clicked: null };
    });
    await sleep(2000);
    const gone = !(await couponInApi(code));
    out.couponDelete.verify = { del, nativeDialogs: dialogs, modal, stillBeforeConfirm: stillBefore, closedVia, modalAfterClose, stillAfterCancel, del2, modal2, confirmed, goneAfterConfirm: gone };
    if (!gone) {
      // cleanup fallback: try the UI confirm once more
      await clickDeleteRow(); await sleep(1200);
      await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const b = d && [...d.querySelectorAll("button")].find((x) => /delete coupon/i.test(x.innerText || "")); b?.click(); });
      await sleep(2000);
      out.couponDelete.cleanupRetryGone = !(await couponInApi(code));
    }
  }
  await ctx.close();
}

// ---------- (4) deals EN cards re-probe (L47-C sweep read 0 cards EN, A sweep + C perf read 18) ----------
{
  for (const w of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
    await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => out.errors.push("deals-probe pageerror: " + String(e).slice(0, 160)));
    await page.goto(B + "/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
    const counts = {};
    for (const t of [1500, 3500, 6000]) { await sleep(t === 1500 ? 1500 : t === 3500 ? 2000 : 2500); counts["t" + t] = await page.evaluate(() => document.querySelectorAll(".product-card").length); }
    out.dealsEn["w" + w] = counts;
    await ctx.close();
  }
}
// ---------- (5) singular "1 Review" EN on the 1-review PDP (L47-C fresh.pdp reviewCount "1") ----------
{
  const res = await fetch(B + "/api/v1/products?per_page=1"); const dd = await res.json(); const pid = dd.items?.[0]?.id;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("singular pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.singularEn = await page.evaluate(() => { const t = document.body.innerText || ""; return { pid: null, has1Reviews: /\b1 Reviews\b/.test(t), has1Review: /\b1 Review\b/.test(t), reviewCount: (t.match(/\d+\s*[Rr]eview/) || [null])[0] }; });
  out.singularEn.pid = pid;
  await ctx.close();
}
// ---------- (6) dialog close X size (L66-B main probe returned null — inconclusive) ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const opened = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add product|new product/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
  await sleep(1500);
  out.closeX = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dialogOpen: false };
    const xs = [...d.querySelectorAll(".icon-button, button[aria-label*='lose' i], button[aria-label*='dismiss' i]")].map((x) => { const r = x.getBoundingClientRect(); return { cls: x.className.slice(0, 40), label: x.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height) }; });
    return { dialogOpen: true, title: d.querySelector("h2")?.innerText?.slice(0, 60) ?? null, closeButtons: xs };
  });
  await page.keyboard.press("Escape"); await sleep(500);
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66b-follow.json", JSON.stringify(out, null, 2));
console.log("L66-FIX reconfirm done.");
console.log("headline:", JSON.stringify(out.headline));
console.log("replyBn:", JSON.stringify(out.replyBn));
console.log("couponDelete:", JSON.stringify(out.couponDelete).slice(0, 1200));
console.log("dealsEn:", JSON.stringify(out.dealsEn));
console.log("singularEn:", JSON.stringify(out.singularEn));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
