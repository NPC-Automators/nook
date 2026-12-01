// L63-A carry-over re-verify: headline persists, reply-time BN, coupon Delete
// modal, deals EN, dialog close x44 — probes adapted from prior-loop B-lane F2 sections
// (same selectors/steps, L63 naming). Demo seller only for seller tabs; buyer
// quick-view dialog for the close-X measurement. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 63, lane: "l63a-carry", errors: [], carry: {} };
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
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300), closeX: (() => { const x = d.querySelector(".icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() };
});

// ---------- coupon Delete confirm (same steps as prior loop B lane) ----------
{
  const { ctx, page } = await sellerCtx();
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L63A" + String(Math.floor(Math.random() * 900 + 100));
  const created = await api("POST", "/seller/coupons", STOK, { code, percent: 10 });
  out.carry.couponCreateApi = { status: created.status, body: JSON.stringify(created.j).slice(0, 120) };
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3500);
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
  const dismissed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return false;
    const b = [...d.querySelectorAll("button")].find((x) => /cancel|close/i.test(x.innerText || "") || x.classList.contains("icon-button"));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  const stillAfterDismiss = JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  const del2 = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(1500);
  const confirmed = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]"); if (!d) return { modal: false };
    const b = [...d.querySelectorAll("button")].find((x) => /delete|confirm/i.test(x.innerText || ""));
    if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null };
  });
  await sleep(2000);
  const gone = !JSON.stringify((await api("GET", "/seller/coupons", STOK)).j).includes(code);
  out.carry.couponDelete = { code, ...del, nativeDialogs: dialogs, modal, stillBeforeConfirm: stillBefore, dismissed, stillAfterDismiss, del2, confirmed, goneAfterConfirm: gone };
  await ctx.close();
}

// ---------- headline persistence + reply-time BN + 44px census (same as prior loop B lane) ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const headline = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    if (!inp) return { found: false };
    inp.value = "L63A Headline Test"; inp.dispatchEvent(new Event("input", { bubbles: true }));
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /^save$/i.test((x.innerText || "").trim()));
    if (b) { b.click(); return { found: true, saved: true }; } return { found: true, saved: false };
  });
  await sleep(2000);
  const headlineAfter = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    const note = (document.querySelector("#suite-main")?.innerText ?? "").match(/.{0,60}headline.{0,80}/i)?.[0] ?? null;
    return { value: inp?.value ?? null, note };
  });
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3000);
  const headlineReload = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  await page.evaluate(() => { const inp = document.querySelector("#suite-main input[name='headline']"); if (inp) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); const b = [...document.querySelectorAll("#suite-main button")].find((x) => /^save$/i.test((x.innerText || "").trim())); b?.click(); } });
  await sleep(1500);
  out.carry.headline = { ...headline, afterSave: headlineAfter, afterReload: headlineReload };
  // reply-time BN options
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {} });
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.carry.replyTimeBn = await page.evaluate(() => {
    const sel = document.querySelector("#suite-main select[name='reply'], #suite-main select[name='replyTime']");
    return sel ? [...sel.options].map((o) => o.text) : { found: false };
  });
  await ctx.close();
}

// ---------- dialog close X: seller demo-login dialog (prior-loop B-lane probe) + buyer quick-view ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.carry.closeXSeller = await page.evaluate(() => { const x = document.querySelector("dialog[open] .icon-button"); if (!x) return null; const r = x.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
  await ctx.close();
  // buyer quick-view dialog close X @1280 EN
  const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await bctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const bp = await bctx.newPage();
  bp.on("pageerror", (e) => out.errors.push("buyer pageerror: " + String(e).slice(0, 160)));
  await bp.goto(B + "/commerce.html?view=search&q=sneakers", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const qvBtn = await bp.$('.preview-btn[data-do="see-preview"]');
  if (qvBtn) {
    await qvBtn.click({ force: true }); await sleep(2000);
    out.carry.closeXQuickView = await bp.evaluate(() => {
      const d = document.querySelector("dialog[open]"); if (!d) return { dialog: false };
      const x = d.querySelector(".icon-button, [aria-label*='close' i], button.close");
      if (!x) return { dialog: true, closeBtn: false };
      const r = x.getBoundingClientRect();
      return { dialog: true, closeBtn: true, w: Math.round(r.width), h: Math.round(r.height), label: (x.getAttribute("aria-label") || x.innerText || "").trim().slice(0, 40) };
    });
  } else out.carry.closeXQuickView = { found: false };
  await bctx.close();
}

// ---------- deals EN @1280 explicit ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", (e) => errs.push(String(e).slice(0, 120)));
  await page.goto(B + "/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.carry.dealsEn = await page.evaluate(() => {
    const t = document.querySelector("#suite-main, #market-main, main")?.innerText ?? "";
    return { cards: document.querySelectorAll(".product-card").length, hasDeals: /deals/i.test(t), hasBigSale: /big sale/i.test(t), heading: (t.split("\n").find((l) => /deal|sale/i.test(l)) || "").slice(0, 60), overflow: document.documentElement.scrollWidth > window.innerWidth };
  });
  out.carry.dealsEn.pageErrors = errs;
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l63a-carry.json", JSON.stringify(out, null, 2));
console.log("L63-A carry done.");
console.log(JSON.stringify(out.carry, null, 2));
console.log("pageerrors:", out.errors.length);
