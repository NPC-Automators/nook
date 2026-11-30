// L27 follow-up: resolve the concurrent worker's probe artifacts with correct shapes.
// (1) buyer checkout end-to-end (correct address body, POST /checkout, cancel by UUID,
// delete with password), (2) coupon Delete confirm via UI-created coupon,
// (3) headline with the real Save button, (4) reply-time BN in a clean context,
// (5) dialog close X @1280. Real Chromium, local :3000. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 27, lane: "follow", errors: [], buyerFlow: {}, couponDelete: {}, headline: {}, replyBn: {}, closeX: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const demo = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const STOK = demo.j.data?.token;
out.demoLogin = demo.status;
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const dlgInfo = async (page) => page.evaluate(() => {
  const d = document.querySelector("dialog[open]");
  if (!d) return null;
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), text: d.innerText.slice(0, 300) };
});

// (1) buyer flow, correct shapes
{
  const email = `l27f-buyer-${Date.now()}@nook.test`;
  const pw = "L27f-Buyer-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L27F Buyer" });
  const tok = reg.j.data?.token;
  out.buyerFlow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const { ctx, page } = await ctxWith(1280, "en", tok);
    const res = await fetch(B + "/api/v1/products?per_page=1"); const d = await res.json(); const pid = d.items?.[0]?.id;
    await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const added = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(2500);
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L27F Buyer", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    out.buyerFlow.address = { status: addr.status, hasId: !!addrId };
    let orderId = null;
    if (addrId) {
      const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
      const ord = place.j.data?.orders?.[0] ?? {};
      orderId = ord.id ?? null;
      out.buyerFlow.checkout = { status: place.status, orderNo: ord.order_number ?? null, orderId };
      if (orderId) {
        const cancel = await api("POST", `/orders/${orderId}/cancel`, tok, {});
        out.buyerFlow.cancel = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 160) };
      }
    }
    out.buyerFlow.addedToCart = added;
    const del = await api("DELETE", "/auth/account", tok, { password: pw });
    const relogin = await api("POST", "/auth/login", null, { email, password: pw });
    out.buyerFlow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
    await ctx.close();
  }
}

// (2) coupon delete via UI
{
  const { ctx, page } = await ctxWith(1280, "en", STOK);
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type()); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const code = "L27F" + String(Math.floor(Math.random() * 900 + 100));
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

// (3) headline with real Save button
{
  const { ctx, page } = await ctxWith(1280, "en", STOK);
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const btns = await page.evaluate(() => [...document.querySelectorAll("#suite-main button")].map((b) => (b.innerText || "").trim()).filter(Boolean).slice(0, 20));
  const saved = await page.evaluate(() => {
    const inp = document.querySelector("#suite-main input[name='headline']");
    if (!inp) return { found: false };
    inp.value = "L27F Headline Test"; inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true }));
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /save/i.test(x.innerText || ""));
    if (b) { b.click(); return { found: true, btn: b.innerText.trim() }; } return { found: true, btn: null };
  });
  await sleep(2500);
  const afterSave = await page.evaluate(() => ({ value: document.querySelector("#suite-main input[name='headline']")?.value ?? null, toast: document.querySelector("#suite-toast")?.innerText?.slice(0, 120) ?? "" }));
  await page.reload({ waitUntil: "domcontentloaded" }); await sleep(3000);
  const afterReload = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  const lsKey = await page.evaluate(() => { try { return JSON.parse(localStorage.getItem("nook-market-seller-store") || "{}").headline ?? null; } catch (e) { return "parse-error"; } });
  await page.evaluate(() => { const inp = document.querySelector("#suite-main input[name='headline']"); if (inp) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true })); const b = [...document.querySelectorAll("#suite-main button")].find((x) => /save/i.test(x.innerText || "")); b?.click(); } });
  await sleep(1500);
  const afterClear = await page.evaluate(() => document.querySelector("#suite-main input[name='headline']")?.value ?? null);
  out.headline = { buttons: btns, saved, afterSave, afterReload, localStorageHeadline: lsKey, afterClear };
  await ctx.close();
}

// (4) reply-time BN in a clean context
{
  const { ctx, page } = await ctxWith(1280, "bn", STOK);
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.replyBn = await page.evaluate(() => [...document.querySelectorAll("#suite-main select")].map((s) => ({ name: s.name, options: [...s.options].map((o) => o.text) })));
  await ctx.close();
}

// (5) close X @1280 — sign-in dialog on seller page logged out
{
  const { ctx, page } = await ctxWith(1280, "en", null);
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const signIn = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button, #market-header button")].find((x) => /^sign in$/i.test((x.innerText || "").trim())); if (b) { b.click(); return true; } return false; });
  await sleep(1500);
  out.closeX = { signInClicked: signIn, ...(await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dialogOpen: false };
    const x = d.querySelector(".icon-button");
    if (!x) return { dialogOpen: true, closeBtn: null };
    const r = x.getBoundingClientRect();
    return { dialogOpen: true, closeBtn: { w: Math.round(r.width), h: Math.round(r.height) } };
  })) };
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l27-follow.json", JSON.stringify(out, null, 2));
console.log("L27-FOLLOW done.");
console.log("buyerFlow:", JSON.stringify(out.buyerFlow));
console.log("couponDelete:", JSON.stringify(out.couponDelete).slice(0, 700));
console.log("headline:", JSON.stringify(out.headline));
console.log("replyBn:", JSON.stringify(out.replyBn));
console.log("closeX:", JSON.stringify(out.closeX));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 5)));
