// L25-B seller audit: Loop 25 carry-overs 1-9 + BN spot re-verify + orders lifecycle re-check.
// Real Chromium (headless_shell-1148), local :3000. Demo seller only; test products/coupons
// created via UI/API and deleted via real API/UI. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 25, lane: "B-seller", errors: [], carry: {}, bn: {}, lifecycle: {} };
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
  const btns = [...d.querySelectorAll("button")].map((b) => { const r = b.getBoundingClientRect(); return { txt: b.innerText.trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) }; });
  const x = d.querySelector(".icon-button");
  const xr = x?.getBoundingClientRect();
  return { title: (d.querySelector("h2")?.innerText ?? "").trim().slice(0, 80), btns, closeX: x ? { w: Math.round(xr.width), h: Math.round(xr.height) } : null };
});

// ---------- (1) Coupon Delete: confirmation? ----------
{
  const { ctx, page } = await sellerCtx();
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push(d.type() + ": " + d.message().slice(0, 160)); await d.dismiss(); });
  await page.goto(B + "/commerce.html?view=seller&tab=promotions", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  // create coupon via UI
  const created = await page.evaluate(() => {
    const b = [...document.querySelectorAll("#suite-main button")].find((x) => /create coupon/i.test(x.innerText || ""));
    if (b) { b.click(); return true; } return false;
  });
  await sleep(1200);
  const code = "L25B" + String(Math.floor(Math.random() * 900 + 100));
  let createdOk = false;
  if (created) {
    const f = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
    await f("code", code);
    await f("percent", "10");
    const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save|create/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(3000);
    const list = await api("GET", "/seller/coupons", STOK);
    createdOk = (list.j.data ?? list.j ?? []).some?.((c) => (c.code ?? c.f0) === code) ?? JSON.stringify(list.j).includes(code);
    out.carry.couponCreate = { clicked: created, save, code, inApi: createdOk };
  } else out.carry.couponCreate = { clicked: false };
  // click Delete on that coupon; record any confirm (native dialog or modal) BEFORE it fires
  const del = await page.evaluate((cd) => {
    const rows = [...document.querySelectorAll("#suite-main table tr")];
    const row = rows.find((r) => r.innerText.includes(cd));
    if (!row) return { found: false };
    const b = [...row.querySelectorAll("button")].find((x) => /delete/i.test(x.innerText || ""));
    if (!b) return { found: true, btn: false };
    b.click(); return { found: true, btn: true };
  }, code);
  await sleep(2500);
  const afterDlg = await dlgInfo(page);
  const list2 = await api("GET", "/seller/coupons", STOK);
  const stillThere = JSON.stringify(list2.j).includes(code);
  out.carry.couponDelete = { ...del, nativeDialogs: dialogs, modalAfterClick: afterDlg, stillInApiAfterDismiss: stillThere, toast: await page.evaluate(() => document.querySelector("#suite-toast")?.innerText?.slice(0, 160) ?? "") };
  await page.screenshot({ path: OUT + "l25b-coupon-delete-1280.png" });
  // cleanup: if still there, delete via API (real delete, no UI confirm needed for cleanup)
  if (stillThere) {
    const all = await api("GET", "/seller/coupons", STOK);
    const row = (all.j.data ?? all.j ?? []).find?.((c) => (c.code ?? c.f0) === code);
    if (row?.id) { const d = await api("DELETE", "/seller/coupons/" + encodeURIComponent(row.id), STOK); out.carry.couponCleanupApi = d.status; }
  }
  console.log("couponDelete:", JSON.stringify(out.carry.couponDelete).slice(0, 700));
  await ctx.close();
}

// ---------- (2) >5MB image: at-selection validation + save toast ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  const fill = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
  await fill("name", "L25B Big Image Widget");
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(500);
  await fill("price", "599");
  await page.evaluate(() => document.querySelector('[data-ptab-btn="basic"]')?.click());
  await sleep(500);
  const fi = await page.$('dialog[open] input[type="file"][name="photoFile"]');
  let setRes = "no-input";
  if (fi) { await fi.setInputFiles("/tmp/l24b-big.png"); setRes = "set-7692438-bytes"; }
  await sleep(1200);
  const atSelection = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    const txt = d?.innerText ?? "";
    return { hasInlineError: /too large|5 ?MB|exceed/i.test(txt), snippet: (txt.match(/.{0,60}(too large|5 ?MB|exceed).{0,80}/i) ?? [""])[0], fileNameShown: [...d.querySelectorAll("input[type=file]")].map((i) => i.files?.[0]?.name ?? "") };
  });
  const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
  await sleep(4000);
  const toast = await page.evaluate(() => document.querySelector("#suite-toast")?.innerText?.slice(0, 300) ?? "");
  // find product via API, check images + delete it
  const list = await api("GET", "/seller/products?per_page=100", STOK);
  const items = list.j.data?.items ?? list.j.items ?? list.j.data ?? [];
  const mine = (Array.isArray(items) ? items : []).find((p) => p.name === "L25B Big Image Widget");
  out.carry.bigImage = { setRes, atSelection, saveBtn: save, toast, product: mine ? { id: mine.id, images: mine.images ?? mine.image_urls ?? null, status: mine.status } : null };
  if (mine?.id) { const d = await api("DELETE", "/seller/products/" + encodeURIComponent(mine.id), STOK); out.carry.bigImage.cleanupDelete = d.status; }
  console.log("bigImage:", JSON.stringify(out.carry.bigImage).slice(0, 800));
  await ctx.close();
}

// ---------- (3) UUID filenames in Verification docs table + KYC status ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.carry.verification = await page.evaluate(() => {
    const txt = document.querySelector("#suite-main")?.innerText ?? "";
    const uuids = txt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    const kycRows = [...document.querySelectorAll("[data-kyc-status]")].map((e) => e.innerText.trim().slice(0, 120));
    const docsTable = [...document.querySelectorAll("#suite-main table")].map((t) => t.innerText.slice(0, 400));
    return { uuidCount: uuids.length, uuidSamples: uuids.slice(0, 4), kycStatus: kycRows, docsTables: docsTable };
  });
  await page.screenshot({ path: OUT + "l25b-verification-1280.png" });
  console.log("verification:", JSON.stringify(out.carry.verification).slice(0, 700));
  await ctx.close();
}

// ---------- (4) Dept default + (5) variant stock two saves ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.carry.deptDefault = await page.evaluate(() => {
    const sel = document.querySelector('dialog[open] select[name="category"]');
    const sub = document.querySelector('dialog[open] select[name="subcategory"]');
    return sel ? { selectedValue: sel.value, firstOption: sel.options[0]?.value, selectedIndex: sel.selectedIndex, subFirst: sub?.options[0]?.textContent ?? null, subValue: sub?.value ?? null } : { noSelect: true };
  });
  const fill = async (n, v) => { const el = await page.$(`dialog[open] [name="${n}"]`); if (el) { await el.fill(v); return true; } return false; };
  await fill("name", "L25B No Dept Widget");
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await sleep(500);
  await fill("price", "499");
  // variant fields present in THIS new-product edit?
  out.carry.variantFirstEdit = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    const stockInputs = [...d.querySelectorAll('input[name^="vs_"]')].map((i) => i.name);
    return { vname0: d.querySelector('[name="vname0"]')?.value ?? null, stockInputs, hasStockFieldset: /Stock & price per variant/.test(d.innerText) };
  });
  await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
  await fill("vname0", "Size");
  await fill("vopts0", "S, M, L");
  await sleep(400);
  out.carry.variantAfterTyping = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    return { stockInputs: [...d.querySelectorAll('input[name^="vs_"]')].map((i) => i.name), hasStockFieldset: /Stock & price per variant/.test(d.innerText) };
  });
  const save = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(4000);
  const list = await api("GET", "/seller/products?per_page=100", STOK);
  const items = list.j.data?.items ?? list.j.items ?? list.j.data ?? [];
  const mine = (Array.isArray(items) ? items : []).find((p) => p.name === "L25B No Dept Widget");
  out.carry.deptProduct = { save, product: mine ? { id: mine.id, category: mine.category, sub: mine.sub, variants: mine.variants ?? null, stock: mine.stock } : null };
  // second edit: do variant stock inputs appear now?
  if (mine?.id) {
    await page.evaluate((id) => { const b = [...document.querySelectorAll('#suite-main [data-do="seller-product-edit"]')].find((x) => x.dataset.value === id); b?.click(); }, mine.id);
    await sleep(2000);
    await page.evaluate(() => document.querySelector('[data-ptab-btn="price"]')?.click());
    await sleep(600);
    out.carry.variantSecondEdit = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      return { stockInputs: [...d.querySelectorAll('input[name^="vs_"]')].map((i) => ({ name: i.name, value: i.value })) };
    });
    // set S stock 5, save, verify via API
    const setS = await page.evaluate(() => { const i = document.querySelector('dialog[open] input[name="vs_Size:S"]'); if (i) { i.value = "5"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; } return false; });
    await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save/i.test(x.innerText || "")); b?.click(); });
    await sleep(4000);
    const det = await api("GET", "/seller/products/" + encodeURIComponent(mine.id), STOK);
    out.carry.variantSecondSave = { setS, detail: det.j.data ?? det.j };
    const d = await api("DELETE", "/seller/products/" + encodeURIComponent(mine.id), STOK);
    out.carry.deptProduct.cleanupDelete = d.status;
  }
  console.log("dept/variant:", JSON.stringify({ dept: out.carry.deptDefault, first: out.carry.variantFirstEdit, after: out.carry.variantAfterTyping, prod: out.carry.deptProduct, second: out.carry.variantSecondEdit }).slice(0, 1200));
  await ctx.close();
}

// ---------- (6) Fee copy + (7) 40h census + (8) Headline + (9) close x ----------
{
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.carry.feeCopy = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const lines = t.split("\n").filter((l) => /5%|fee/i.test(l)).slice(0, 8);
    return { lines };
  });
  const fin = await api("GET", "/seller/finances", STOK);
  out.carry.feeApi = { status: fin.status, j: fin.j?.data ?? fin.j };
  // 40h census: store-profile, settings, affiliate, verification file inputs; orders bulk-ship; overview task rows; products View link
  const census = {};
  const measure = async (tab, fn) => {
    await page.goto(B + "/commerce.html?view=seller&tab=" + tab, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    census[tab] = await page.evaluate(fn);
  };
  await measure("store-profile", () => [...document.querySelectorAll('#suite-main input, #suite-main select, #suite-main textarea, #suite-main button, #suite-main a')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ tag: el.tagName, name: el.name || (el.innerText || "").trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height) })));
  await measure("settings", () => [...document.querySelectorAll('#suite-main input, #suite-main select, #suite-main button')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ tag: el.tagName, name: el.name || (el.innerText || "").trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height) })));
  await measure("overview", () => {
    const rows = [...document.querySelectorAll('#suite-main a, #suite-main button')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ txt: (el.innerText || "").trim().slice(0, 40), h: Math.round(el.getBoundingClientRect().height) }));
    return rows.slice(0, 20);
  });
  await measure("products", () => [...document.querySelectorAll('#suite-main a, #suite-main button')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ txt: (el.innerText || "").trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height), w: Math.round(el.getBoundingClientRect().width) })).slice(0, 20));
  await measure("orders", () => [...document.querySelectorAll('#suite-main input, #suite-main select, #suite-main button')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((el) => ({ tag: el.tagName, name: el.name || (el.innerText || "").trim().slice(0, 30), h: Math.round(el.getBoundingClientRect().height) })).slice(0, 20));
  out.carry.census1280 = census;
  // headline: read honesty note + save a headline + check server store object
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.carry.headline = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const note = t.split("\n").find((l) => /browser only/i.test(l)) ?? "";
    const hl = document.querySelector('#suite-main input[name="headline"]');
    return { note: note.slice(0, 400), headlineMentionsBrowserOnly: /headline/i.test(note), headlineValue: hl?.value ?? null };
  });
  const storeBefore = await api("GET", "/seller/store", STOK);
  out.carry.headline.serverBefore = { status: storeBefore.status, keys: Object.keys(storeBefore.j?.data ?? storeBefore.j ?? {}), hasHeadline: ("headline" in (storeBefore.j?.data ?? storeBefore.j ?? {})) };
  const setHl = await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = "L25B Test Headline"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; } return false; });
  await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
  await sleep(3000);
  const storeAfter = await api("GET", "/seller/store", STOK);
  const hlAfter = await page.evaluate(() => document.querySelector('#suite-main input[name="headline"]')?.value ?? null);
  out.carry.headline.save = { setHl, serverAfterHasHeadline: ("headline" in (storeAfter.j?.data ?? storeAfter.j ?? {})), headlineStillInInput: hlAfter, toast: await page.evaluate(() => document.querySelector("#suite-toast")?.innerText?.slice(0, 160) ?? "") };
  // restore headline to blank
  await page.evaluate(() => { const i = document.querySelector('#suite-main input[name="headline"]'); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } });
  await page.evaluate(() => { const b = [...document.querySelectorAll('#suite-main button')].find((x) => /save store profile/i.test(x.innerText || "")); b?.click(); });
  await sleep(2000);
  // close x @1280 in a seller modal (open Add product)
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.carry.closeX1280 = await dlgInfo(page);
  await page.screenshot({ path: OUT + "l25b-wizard-1280.png" });
  console.log("fee/census/headline/closeX:", JSON.stringify({ fee: out.carry.feeCopy, census, headline: out.carry.headline, closeX: out.carry.closeX1280 }).slice(0, 1600));
  await ctx.close();
}

// ---------- BN spot re-verify (F3 claimed 0 EN in register/wizard/tabs) ----------
{
  const { ctx, page } = await sellerCtx(1280, "bn");
  const latinLeaves = async () => page.evaluate(() => {
    const leaves = [];
    const walk = document.createTreeWalker(document.querySelector("#suite-main") ?? document.body, NodeFilter.SHOW_ELEMENT);
    let n;
    while ((n = walk.nextNode())) {
      if (n.children.length === 0) { const t = (n.textContent || "").trim(); if (/[A-Za-z]{3,}/.test(t) && t.length < 140) leaves.push(t.slice(0, 90)); }
    }
    return leaves;
  });
  await page.goto(B + "/commerce.html?view=seller&tab=verification", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.bn.verification = await latinLeaves();
  await page.goto(B + "/commerce.html?view=seller&tab=store-profile", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.bn.storeProfile = await latinLeaves();
  // wizard in BN
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await page.evaluate(() => document.querySelector('[data-do="seller-product-edit"]')?.click());
  await sleep(1500);
  out.bn.wizardBasic = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    const leaves = [];
    if (d) { const walk = document.createTreeWalker(d, NodeFilter.SHOW_ELEMENT); let n; while ((n = walk.nextNode())) { if (n.children.length === 0) { const t = (n.textContent || "").trim(); if (/[A-Za-z]{3,}/.test(t) && t.length < 140) leaves.push(t.slice(0, 90)); } } }
    return leaves;
  });
  await page.screenshot({ path: OUT + "l25b-wizard-bn-1280.png" });
  // register step 1 in BN
  await page.goto(B + "/commerce.html?view=seller-register", { waitUntil: "domcontentloaded" });
  await sleep(3000);
  out.bn.register1 = await latinLeaves();
  console.log("bn:", JSON.stringify({ ver: (out.bn.verification || []).length, sp: (out.bn.storeProfile || []).length, wiz: (out.bn.wizardBasic || []).length, reg: (out.bn.register1 || []).length }));
  await ctx.close();
}

// ---------- orders lifecycle re-check (fresh buyer via API, seller UI ship) ----------
{
  const EMAIL = "l25b-buyer@nook.test", PASS = "L25bBuyer-1!";
  const reg = await api("POST", "/auth/register", null, { name: "L25B Buyer", email: EMAIL, password: PASS, phone: "01712345679" });
  const BTOK = reg.j.data?.token ?? reg.j.token;
  // buyer: address + cart + checkout via API (setup only; UI verifies the seller side)
  const addr = await api("POST", "/addresses", BTOK, { name: "L25B Buyer", phone: "01712345679", address: "House 1, Road 2, Dhaka", city: "Dhaka" });
  const addrId = addr.j.data?.id ?? addr.j.id;
  const prods = await api("GET", "/products?per_page=1", BTOK);
  const p0 = (prods.j.items ?? prods.j.data?.items ?? [])[0];
  const cart = await api("POST", "/cart", BTOK, { product_id: p0.id, qty: 1 });
  const co = await api("POST", "/orders", BTOK, { address_id: addrId, payment: "cod" });
  out.lifecycle.setup = { reg: reg.status, addr: addr.status, cart: cart.status, checkout: co.status, order: co.j.data?.order_number ?? co.j.order_number ?? JSON.stringify(co.j).slice(0, 200) };
  const orderNo = co.j.data?.order_number ?? co.j.order_number;
  const orderId = co.j.data?.id ?? co.j.id;
  const { ctx, page } = await sellerCtx();
  await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  // open Manage for the order via UI
  const opened = await page.evaluate((on) => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(on));
    if (!row) return { row: false };
    const b = [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || ""));
    if (b) { b.click(); return { row: true, btn: b.innerText.trim() }; } return { row: true, btn: false };
  }, orderNo);
  await sleep(2000);
  out.lifecycle.managePlaced = { ...opened, dlg: await dlgInfo(page) };
  // confirm + ship via UI buttons if present
  const confirm = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /confirm order/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(2500);
  const opened2 = await page.evaluate((on) => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(on));
    const b = row ? [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || "")) : null;
    if (b) { b.click(); return true; } return false;
  }, orderNo);
  await sleep(2000);
  const ship = await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1500);
  const shipSubmit = await page.evaluate(() => {
    const d = document.querySelector("dialog[open]");
    if (!d) return { dlg: false };
    const tr = d.querySelector('input[name="tracking_number"], input[name="tracking"]');
    if (tr) { tr.value = "L25BTRK001"; tr.dispatchEvent(new Event("input", { bubbles: true })); }
    const b = [...d.querySelectorAll("button")].find((x) => /mark shipped/i.test(x.innerText || ""));
    if (b) { b.click(); return { dlg: true, trackingFilled: !!tr }; } return { dlg: true, btn: false };
  });
  await sleep(3000);
  const st = await api("GET", "/seller/orders/" + encodeURIComponent(orderId), STOK);
  out.lifecycle.shipped = { confirm, opened2, ship, shipSubmit, apiStatus: st.j.data?.status ?? st.j.status, carrier: st.j.data?.carrier ?? st.j.carrier, tracking: st.j.data?.tracking_number ?? st.j.tracking_number };
  // reopen Manage on shipped order: Cancel must be absent
  await page.evaluate((on) => {
    const row = [...document.querySelectorAll("#suite-main table tr")].find((r) => r.innerText.includes(on));
    const b = row ? [...row.querySelectorAll("button, a")].find((x) => /manage|view/i.test(x.innerText || "")) : null;
    b?.click();
  }, orderNo);
  await sleep(2000);
  out.lifecycle.manageShipped = await dlgInfo(page);
  await page.screenshot({ path: OUT + "l25b-shipped-modal-1280.png" });
  await ctx.close();
  // cleanup buyer (deletes order)
  const del = await api("DELETE", "/auth/account", BTOK, { password: PASS });
  out.lifecycle.cleanup = { status: del.status, orders_deleted: del.j?.orders_deleted ?? del.j?.data?.orders_deleted };
  console.log("lifecycle:", JSON.stringify(out.lifecycle).slice(0, 900));
}
fs.writeFileSync(OUT + "l25b-audit.json", JSON.stringify(out, null, 2));
console.log("L25-B DONE errors:", JSON.stringify(out.errors));
await browser.close();
