// L48-B EXTRA seller pass: full seller flow beyond l48b-audit/follow.
// - all 3 demo sellers login (approved / pending / rejected) + overview render
// - Seller Center tabs census (20 tabs, EN 1280 + BN 390 spot)
// - registration wizard 6 steps via UI incl. KYC doc uploads (demo placeholders)
// - product create (real image) / edit / delete via UI
// - order status transition placed -> shipped via UI; shipped-order action set
// - finances withdrawal modal (open only, no submit); disputes reply/counter-offer/escalate (open+cancel)
// - home image/AI search carry-over check
// Real Chromium (headless_shell-1148), local :3000. Cleanup via real API/UI only.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TS = Date.now();
const out = { loop: 48, lane: "B-seller-extra", errors: [], logins: {}, tabs: {}, tabs390bn: {}, homeCarry: {}, register: {}, product: {}, orders: {}, finances: {}, disputes: {}, messages: {}, cleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
async function section(name, fn) { try { await fn(); } catch (e) { out.errors.push(name + ": " + String(e).slice(0, 200)); } }
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const DEMO_PW = "Demo-Seller-2026!";
const sellers = [
  ["approved", "demo-seller@nook.demo", "Demo Store"],
  ["pending", "demo-direct-seller@nook.demo", "Demo Direct Store"],
  ["rejected", "demo-business-seller@nook.demo", "Demo Business Store"],
];
async function sellerCtx(token, w = 1280, lang = "en") {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}

// ---------- 1. all three demo sellers ----------
await section("logins", async () => {
  for (const [expect, email, storeName] of sellers) {
    const login = await api("POST", "/auth/login", null, { email, password: DEMO_PW });
    const tok = login.j.data?.token;
    const rec = { apiStatus: login.status, token: !!tok };
    if (tok) {
      const { ctx, page } = await sellerCtx(tok);
      await page.goto(B + "/commerce.html?view=seller&tab=overview", { waitUntil: "domcontentloaded" });
      await sleep(3500);
      const info = await page.evaluate(() => {
        const t = document.querySelector("#suite-main")?.innerText ?? "";
        return { len: t.length, storeShown: t.includes("Demo"), heading: document.querySelector("#suite-main h1")?.innerText ?? null, kycSnippet: (t.match(/Verification[^.\n]{0,80}/i) || t.match(/verification[^.\n]{0,80}/i) || [""])[0], banner: (t.match(/complete verification[^.\n]{0,80}/i) || [""])[0] };
      });
      const me = await api("GET", "/seller/store", tok);
      rec.browser = info;
      rec.storeApi = { status: me.status, name: me.j.data?.name ?? me.j.name ?? null, kyc: me.j.data?.kyc?.status ?? me.j.kyc?.status ?? null };
      await ctx.close();
    }
    out.logins[expect] = rec;
  }
});

// ---------- 2. tabs census (demo seller #1) ----------
await section("tabs", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const tabs = ["overview", "products", "inventory", "orders", "returns", "reviews", "qa", "performance", "promotions", "analytics", "finances", "notifications", "store-profile", "verification", "settings", "messages", "customers", "abandoned", "campaigns", "store-categories"];
  const { ctx, page } = await sellerCtx(tok);
  for (const tab of tabs) {
    await page.goto(B + "/commerce.html?view=seller&tab=" + tab, { waitUntil: "domcontentloaded" });
    await sleep(2600);
    out.tabs[tab] = await page.evaluate(() => {
      const main = document.querySelector("#suite-main");
      const t = main?.innerText ?? "";
      return { len: t.length, overflow: document.documentElement.scrollWidth > window.innerWidth, sw: document.documentElement.scrollWidth, heading: main?.querySelector("h1")?.innerText ?? null, hasTable: !!main?.querySelector("table"), snippet: t.slice(0, 120).replace(/\n/g, " | ") };
    });
  }
  await ctx.close();
  // BN 390 spot check
  const { ctx: ctx2, page: p2 } = await sellerCtx(tok, 390, "bn");
  for (const tab of ["overview", "products", "orders", "finances", "settings"]) {
    await p2.goto(B + "/commerce.html?view=seller&tab=" + tab, { waitUntil: "domcontentloaded" });
    await sleep(2600);
    out.tabs390bn[tab] = await p2.evaluate(() => ({ len: (document.querySelector("#suite-main")?.innerText ?? "").length, overflow: document.documentElement.scrollWidth > window.innerWidth, sw: document.documentElement.scrollWidth }));
  }
  await ctx2.close();
  out._demoTok = undefined;
});

// ---------- 3. home image/AI search carry-over ----------
await section("homeCarry", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("home pageerror: " + String(e).slice(0, 160)));
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.homeCarry = await page.evaluate(() => {
    const t = document.body.innerText || "";
    return {
      hasImageSearch: /search by image|image search|search with image/i.test(t) || !!document.querySelector("[data-do*='image-search'], [aria-label*='image search' i]"),
      hasAiSearch: /ai search|ask ai|search with ai/i.test(t) || !!document.querySelector("[data-do*='ai-search']"),
      hasCameraBtn: !!document.querySelector("button[aria-label*='camera' i], button[title*='image' i]"),
      searchPlaceholder: document.querySelector("input[type='search'], input[name='q']")?.placeholder ?? null,
    };
  });
  await ctx.close();
});

// ---------- 4. registration wizard via UI ----------
const REG_EMAIL = `l48b-seller-${TS}@nook.test`;
const REG_PW = "L48bSeller-2026!";
let regTok = null;
await section("register", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("register pageerror: " + String(e).slice(0, 160)));
  const stepState = async () => page.evaluate(() => {
    const form = document.querySelector("form[data-form='seller-register']");
    const pill = [...document.querySelectorAll(".seller-steps span")].map((s) => ({ t: s.innerText.trim(), cls: s.className }));
    return { step: form?.querySelector("input[name='step']")?.value ?? null, url: location.href, pill, fields: form ? [...form.elements].filter((e) => e.name).map((e) => e.name) : [] };
  });
  // pill render for each step (logged out)
  out.register.pills = {};
  for (let s = 1; s <= 6; s++) {
    await page.goto(B + "/commerce.html?view=seller-register&step=" + s, { waitUntil: "domcontentloaded" });
    await sleep(2200);
    out.register.pills["step" + s] = await stepState();
  }
  // walk: step 1
  await page.goto(B + "/commerce.html?view=seller-register&step=1", { waitUntil: "domcontentloaded" });
  await sleep(2500);
  const fill = async (name, val) => { const el = await page.$(`form[data-form='seller-register'] [name="${name}"]`); if (!el) return false; await el.fill(val); return true; };
  const submitStep = async () => {
    await page.evaluate(() => { const b = document.querySelector("form[data-form='seller-register'] button.solid"); b?.click(); });
    await sleep(3000);
    return stepState();
  };
  out.register.s1 = { filled: [await fill("name", "L48B Test Seller"), await fill("email", REG_EMAIL), await fill("phone", "01712345678"), await fill("password", REG_PW), await fill("passwordConfirm", REG_PW)] };
  out.register.s1.after = await submitStep();
  // step 2: store type (default Direct checked) + brand + 1 category
  await page.evaluate(() => { const c = document.querySelector("form[data-form='seller-register'] input[name^='catplan_']"); c?.click(); });
  out.register.s2 = { after: await submitStep() };
  // step 3: agree
  await page.evaluate(() => { const c = document.querySelector("form[data-form='seller-register'] input[name='agreed']"); if (c && !c.checked) c.click(); });
  out.register.s3 = { after: await submitStep() };
  // step 4: store info
  await fill("storeName", "L48B Test Store");
  await fill("description", "Loop 48 seller audit test store — delete after audit.");
  out.register.s4 = { after: await submitStep() };
  // step 5: payout bKash + mobile, open store
  await fill("payoutMobile", "01712345678");
  out.register.s5 = { after: await submitStep() };
  // token now set? read from browser localStorage
  regTok = await page.evaluate(() => { try { return localStorage.getItem("nook-token"); } catch (e) { return null; } });
  out.register.tokenSet = !!regTok;
  out.register.email = REG_EMAIL;
  // step 6: KYC uploads (demo placeholder files)
  const kyc = {};
  for (const kind of ["nid_front", "nid_back", "owner_photo", "verification_video", "trade_license"]) {
    const input = await page.$(`input[type='file'][data-kyc-kind="${kind}"]`);
    if (!input) { kyc[kind] = { input: false }; continue; }
    await input.setInputFiles(`/tmp/l48b/kyc-${kind}.png`.replace("verification_video.png", "verification_video.mp4"));
    await sleep(3500);
    kyc[kind] = await page.evaluate((k) => {
      const row = document.querySelector(`[data-kyc-row]:has(input[data-kyc-kind="${k}"])`);
      return { input: true, status: row?.querySelector("[data-kyc-status]")?.innerText?.trim() ?? null };
    }, kind);
  }
  out.register.kycUploads = kyc;
  await sleep(2000);
  out.register.kycStatusText = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").match(/Verification status:[^\n]{0,120}/i)?.[0] ?? null);
  // continue to Seller Center
  await page.evaluate(() => { const b = [...document.querySelectorAll("form[data-form='seller-register'] button.solid")].find((x) => /Continue to Seller Center/i.test(x.innerText || "")); b?.click(); });
  await sleep(3500);
  out.register.afterContinue = await page.evaluate(() => ({ url: location.href, heading: document.querySelector("#suite-main h1")?.innerText ?? null, storeShown: (document.querySelector("#suite-main")?.innerText ?? "").includes("L48B Test Store") }));
  // API verify store + kyc
  if (regTok) {
    const st = await api("GET", "/seller/store", regTok);
    out.register.storeApi = { status: st.status, name: st.j.data?.name ?? st.j.name ?? null, kyc: st.j.data?.kyc?.status ?? st.j.kyc?.status ?? null, docs: (st.j.data?.kyc?.documents ?? st.j.kyc?.documents ?? []).length };
    const kycApi = await api("GET", "/seller/kyc", regTok);
    out.register.kycApi = { status: kycApi.status, kycStatus: kycApi.j.data?.status ?? kycApi.j.status ?? null, docs: (kycApi.j.data?.documents ?? kycApi.j.documents ?? []).map((d) => d.kind) };
  }
  await ctx.close();
});

// ---------- 5. product create / edit / delete via UI (demo seller #1) ----------
await section("product", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const { ctx, page } = await sellerCtx(tok);
  await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const opened = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add product|new product/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
  await sleep(1500);
  const form = await page.$("dialog[open] form[data-form='seller-product']");
  out.product.opened = opened;
  out.product.formFound = !!form;
  if (form) {
    const set = async (name, val) => { const el = await page.$(`dialog[open] [name="${name}"]`); if (!el) return false; await el.fill(String(val)); return true; };
    await set("name", "L48B Test Product Audit");
    await set("brand", "L48B Test");
    const cat = await page.$("dialog[open] select[name='category']");
    if (cat) await cat.selectOption("women");
    await sleep(800);
    const sub = await page.$("dialog[open] select[name='subcategory']");
    const subOpts = sub ? await sub.evaluate((s) => [...s.options].map((o) => o.value)) : [];
    if (sub && subOpts.length) await sub.selectOption(subOpts[0]);
    const photo = await page.$("dialog[open] input[name='photoFile']");
    if (photo) await photo.setInputFiles("/tmp/l48b/product.png");
    await sleep(1000);
    // price panel
    await page.evaluate(() => { document.querySelector("dialog[open] [data-ptab-btn='price']")?.click(); });
    await sleep(500);
    await set("price", "299");
    // logistics panel
    await page.evaluate(() => { document.querySelector("dialog[open] [data-ptab-btn='logistics']")?.click(); });
    await sleep(500);
    await set("units", "5");
    // detail panel description
    await page.evaluate(() => { document.querySelector("dialog[open] [data-ptab-btn='detail']")?.click(); });
    await sleep(500);
    await set("description", "Loop 48 seller audit test product — created, edited and deleted in the audit.");
    const pub = await page.evaluate(() => { const s = document.querySelector("dialog[open] select[name='published']"); return s ? s.value : null; });
    out.product.publishedDefault = pub;
    await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save product/i.test(x.innerText || "")); b?.click(); });
    await sleep(4000);
    out.product.dialogAfterSave = await page.evaluate(() => !!document.querySelector("dialog[open]"));
    const list = await api("GET", "/seller/products?search=L48B&per_page=10", tok);
    const found = (list.j.data?.items ?? list.j.items ?? []).find((p) => (p.name ?? "").includes("L48B Test Product"));
    out.product.created = { apiStatus: list.status, found: !!found, id: found?.id ?? null, price: found?.price ?? null, published: found?.published ?? found?.is_published ?? null };
    if (found?.id) {
      out.product.id = found.id;
      // verify image attached
      const det = await api("GET", "/seller/products/" + found.id, tok);
      out.product.detail = { status: det.status, images: (det.j.data?.images ?? det.j.images ?? []).length, stock: det.j.data?.stock ?? det.j.stock ?? null };
      // edit via UI: reopen products, find row, click Edit
      await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
      await sleep(3500);
      const editClicked = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#suite-main table tr")];
        const row = rows.find((r) => r.innerText.includes("L48B Test Product"));
        if (!row) return { found: false };
        const b = [...row.querySelectorAll("button, a")].find((x) => /edit/i.test(x.innerText || "") || /edit/i.test(x.getAttribute("data-do") || ""));
        if (!b) return { found: true, btn: false, btns: [...row.querySelectorAll("button, a")].map((x) => (x.innerText || "").trim()) };
        b.click(); return { found: true, btn: true };
      });
      await sleep(1500);
      out.product.edit = editClicked;
      if (editClicked.btn) {
        const priceEl = await page.$("dialog[open] [name='price']");
        const priceVal = priceEl ? await priceEl.inputValue() : null;
        await page.evaluate(() => { document.querySelector("dialog[open] [data-ptab-btn='price']")?.click(); });
        await sleep(400);
        await set("price", "349");
        await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /save product/i.test(x.innerText || "")); b?.click(); });
        await sleep(3500);
        const after = await api("GET", "/seller/products/" + found.id, tok);
        out.product.edit.afterPrice = after.j.data?.price ?? after.j.price ?? null;
        out.product.edit.dialogPriceBefore = priceVal;
      }
      // delete via UI
      await page.goto(B + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
      await sleep(3500);
      const delClicked = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#suite-main table tr")];
        const row = rows.find((r) => r.innerText.includes("L48B Test Product"));
        if (!row) return { found: false };
        const b = [...row.querySelectorAll("button, a")].find((x) => /delete/i.test(x.innerText || ""));
        if (!b) return { found: true, btn: false };
        b.click(); return { found: true, btn: true };
      });
      await sleep(1500);
      const delModal = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? { title: d.querySelector("h2")?.innerText ?? null, text: d.innerText.slice(0, 200) } : null; });
      const delConfirmed = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return { modal: false }; const b = [...d.querySelectorAll("button")].find((x) => /delete|confirm/i.test(x.innerText || "")); if (b) { b.click(); return { modal: true, clicked: b.innerText.trim() }; } return { modal: true, clicked: null }; });
      await sleep(3000);
      const goneList = await api("GET", "/seller/products?search=L48B&per_page=10", tok);
      const stillThere = JSON.stringify(goneList.j).includes("L48B Test Product");
      out.product.delete = { clicked: delClicked, modal: delModal, confirmed: delConfirmed, goneAfterConfirm: !stillThere };
      if (stillThere) {
        const fb = await api("DELETE", "/seller/products/" + found.id, tok);
        out.product.delete.apiFallback = fb.status;
        const gone2 = await api("GET", "/seller/products/" + found.id, tok);
        out.product.delete.goneAfterApiFallback = gone2.status;
      }
    }
  }
  await ctx.close();
});

// ---------- 6. orders: transition + shipped action set ----------
await section("orders", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const list = await api("GET", "/seller/orders?per_page=100", tok);
  const items = list.j.data?.items ?? list.j.items ?? [];
  const byStatus = {};
  for (const o of items) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
  out.orders.counts = byStatus;
  out.orders.total = items.length;
  const placed = items.find((o) => o.status === "placed");
  const shipped = items.find((o) => o.status === "shipped");
  out.orders.placedId = placed?.id ?? null;
  out.orders.placedNumber = placed?.order_number ?? placed?.number ?? null;
  const { ctx, page } = await sellerCtx(tok);
  if (placed) {
    await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
    await sleep(3500);
    const managed = await page.evaluate((num) => {
      const rows = [...document.querySelectorAll("#suite-main table tr")];
      const row = rows.find((r) => num && r.innerText.includes(num));
      if (!row) return { found: false };
      const b = [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || ""));
      if (!b) return { found: true, btn: false };
      b.click(); return { found: true, btn: true };
    }, placed.order_number ?? placed.number);
    await sleep(1800);
    out.orders.manage = managed;
    const detail = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      if (!d) return { open: false };
      const statusSel = d.querySelector("select[name='status']");
      return { open: true, title: d.querySelector("h2")?.innerText ?? null, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), hasCancel: /cancel order/i.test(d.innerText) };
    });
    out.orders.detailPlaced = detail;
    // Mark shipped via its modal (courier + tracking)
    const shipClicked = await page.evaluate(() => { const b = document.querySelector("dialog[open] button[data-do='seller-ship']"); if (b) { b.click(); return true; } return false; });
    await sleep(1500);
    const shipForm = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const f = d?.querySelector("form[data-form='seller-ship']"); return f ? { form: true, courier: !!f.querySelector("select[name='courier']"), tracking: !!f.querySelector("input[name='tracking']") } : { form: false }; });
    out.orders.shipModal = { clicked: shipClicked, ...shipForm };
    if (shipForm.form) {
      const c = await page.$("dialog[open] select[name='courier']");
      if (c) { const opts = await c.evaluate((s) => [...s.options].map((o) => o.value)); await c.selectOption(opts[0]); }
      await page.fill("dialog[open] input[name='tracking']", "TRK-L48B-001");
      await page.evaluate(() => { const b = [...document.querySelectorAll("dialog[open] button")].find((x) => /mark shipped/i.test(x.innerText || "")); b?.click(); });
      await sleep(3500);
      const after = await api("GET", "/seller/orders/" + placed.id, tok);
      out.orders.afterShip = { apiStatus: after.status, status: after.j.data?.status ?? after.j.status ?? null, tracking: after.j.data?.tracking_number ?? after.j.tracking_number ?? null };
      // now the same order is shipped: reopen Manage, check action set (no cancel, no ship again)
      await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
      await sleep(3500);
      await page.evaluate((num) => { const rows = [...document.querySelectorAll("#suite-main table tr")]; const row = rows.find((r) => num && r.innerText.includes(num)); const b = row && [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || "")); b?.click(); }, placed.order_number ?? placed.number);
      await sleep(1800);
      out.orders.detailShipped = await page.evaluate(() => {
        const d = document.querySelector("dialog[open]");
        if (!d) return { open: false };
        const statusSel = d.querySelector("select[name='status']");
        return { open: true, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), hasCancel: /cancel order/i.test(d.innerText), shippedNote: /can't be cancelled/i.test(d.innerText) };
      });
      await page.keyboard.press("Escape");
    }
  } else {
    out.orders.note = "no placed order available for transition probe";
    if (shipped) {
      await page.goto(B + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
      await sleep(3500);
      await page.evaluate((num) => { const rows = [...document.querySelectorAll("#suite-main table tr")]; const row = rows.find((r) => num && r.innerText.includes(num)); const b = row && [...row.querySelectorAll("button")].find((x) => /manage/i.test(x.innerText || "")); b?.click(); }, shipped.order_number ?? shipped.number);
      await sleep(1800);
      out.orders.detailShipped = await page.evaluate(() => {
        const d = document.querySelector("dialog[open]");
        if (!d) return { open: false };
        const statusSel = d.querySelector("select[name='status']");
        return { open: true, statusOptions: statusSel ? [...statusSel.options].map((o) => o.value) : null, actionButtons: [...d.querySelectorAll("button[data-do]")].map((b) => b.getAttribute("data-do")), hasCancel: /cancel order/i.test(d.innerText), shippedNote: /can't be cancelled/i.test(d.innerText) };
      });
    }
  }
  await ctx.close();
});

// ---------- 7. finances: withdrawal modal (open only) ----------
await section("finances", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const { ctx, page } = await sellerCtx(tok);
  await page.goto(B + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const fin = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { len: t.length, hasPayouts: /Payouts/.test(t), hasAvailable: /Available balance/.test(t), hasWithdrawn: /Withdrawn/.test(t), withdrawBtn: !!([...document.querySelectorAll("#suite-main button")].find((x) => /request payout/i.test(x.innerText || ""))) };
  });
  out.finances.overview = fin;
  const clicked = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /request payout/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
  await sleep(1500);
  out.finances.modal = { clicked, ...(await page.evaluate(() => { const d = document.querySelector("dialog[open]"); if (!d) return { open: false }; return { open: true, title: d.querySelector("h2")?.innerText ?? null, fields: [...d.querySelectorAll("input, select")].map((e) => e.name), text: d.innerText.slice(0, 250) }; })) };
  // close WITHOUT submitting
  await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const x = d?.querySelector(".icon-button"); x?.click(); });
  await sleep(800);
  out.finances.modalClosed = await page.evaluate(() => !document.querySelector("dialog[open]"));
  const wd = await api("GET", "/seller/finances/withdrawals?per_page=100", tok);
  out.finances.withdrawalsApi = { status: wd.status, count: (wd.j.data?.items ?? wd.j.items ?? []).length };
  await ctx.close();
});

// ---------- 8. disputes: reply + counter-offer + escalate (open/cancel) ----------
await section("disputes", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const list = await api("GET", "/seller/disputes?per_page=100", tok);
  const items = list.j.data?.items ?? list.j.items ?? list.j.data ?? [];
  const arr = Array.isArray(items) ? items : [];
  out.disputes.apiCount = arr.length;
  out.disputes.apiStatuses = arr.slice(0, 20).map((d) => d.status);
  const open = arr.find((d) => ["open", "waiting_seller"].includes(d.status));
  out.disputes.openId = open?.id ?? null;
  const { ctx, page } = await sellerCtx(tok);
  await page.goto(B + "/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.disputes.tab = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { len: t.length, hasTable: !!document.querySelector("#suite-main table"), snippet: t.slice(0, 160).replace(/\n/g, " | ") };
  });
  if (open) {
    const opened = await page.evaluate((oid) => {
      const rows = [...document.querySelectorAll("#suite-main table tr")];
      const row = rows.find((r) => oid && r.innerText.includes(String(oid).slice(0, 8)));
      const target = row || rows[1];
      if (!target) return { found: false };
      const b = [...target.querySelectorAll("button, a")].find((x) => /view|manage|open|reply/i.test(x.innerText || ""));
      if (b) { b.click(); return { found: true, btn: (b.innerText || "").trim() }; }
      target.click(); return { found: true, btn: "row-click" };
    }, open.id);
    await sleep(2000);
    out.disputes.opened = opened;
    out.disputes.modal = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]");
      if (!d) return { open: false };
      return { open: true, title: d.querySelector("h2")?.innerText ?? null, hasReplyForm: !!d.querySelector("form[data-form='seller-dispute-reply']"), hasRefundForm: !!d.querySelector("form[data-form='seller-dispute-refund']"), hasReplaceForm: !!d.querySelector("form[data-form='seller-dispute-replace']"), hasEscalate: !!d.querySelector("button[data-do='seller-dispute-escalate']"), refundMax: d.querySelector("form[data-form='seller-dispute-refund'] input[name='amount']")?.max ?? null };
    });
    if (out.disputes.modal.hasReplyForm) {
      // L48: READ-ONLY — do NOT submit another reply to this dispute thread.
      // Verify the earlier (L46) audit reply still renders + the reply form works (fill only).
      out.disputes.priorReplyRenders = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? { hasPriorAuditReply: /audit test reply/i.test(d.innerText), hasReplyTextarea: !!d.querySelector("form[data-form='seller-dispute-reply'] textarea[name='text']") } : { hasPriorAuditReply: false }; });
      await page.fill("dialog[open] form[data-form='seller-dispute-reply'] textarea[name='text']", "L48B audit — reply form fill check only, NOT submitted.");
      out.disputes.replyFormFillOnly = await page.evaluate(() => { const t = document.querySelector("dialog[open] form[data-form='seller-dispute-reply'] textarea[name='text']"); return t ? t.value.slice(0, 60) : null; });
      const after = await api("GET", "/seller/disputes?per_page=100", tok);
      const afterArr = after.j.data?.items ?? after.j.items ?? [];
      const afterOpen = (Array.isArray(afterArr) ? afterArr : []).find((d) => d.id === open.id);
      out.disputes.replyApi = { status: after.status, disputeStatus: afterOpen?.status ?? null, messages: (afterOpen?.messages ?? []).length, lastText: (afterOpen?.messages ?? []).slice(-1)[0]?.text?.slice(0, 120) ?? null };
    }
    // counter-offer form: fill but do NOT submit; record validation/max only
    if (out.disputes.modal.hasRefundForm) {
      out.disputes.counterOffer = await page.evaluate(() => {
        const f = document.querySelector("dialog[open] form[data-form='seller-dispute-refund']");
        if (!f) return { present: false };
        const inp = f.querySelector("input[name='amount']");
        inp.value = "100"; inp.dispatchEvent(new Event("input", { bubbles: true }));
        return { present: true, max: inp.max, filled: inp.value };
      });
    }
    // escalate: open confirm, then CANCEL (never confirm)
    if (out.disputes.modal.hasEscalate) {
      await page.evaluate(() => { document.querySelector("dialog[open] button[data-do='seller-dispute-escalate']")?.click(); });
      await sleep(1500);
      out.disputes.escalateConfirm = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? { open: true, title: d.querySelector("h2")?.innerText ?? null, text: d.innerText.slice(0, 250), buttons: [...d.querySelectorAll("button")].map((b) => (b.innerText || "").trim()).filter(Boolean) } : { open: false }; });
      await page.evaluate(() => { const d = document.querySelector("dialog[open]"); const x = d?.querySelector(".icon-button"); x?.click(); });
      await sleep(800);
      out.disputes.escalateCancelled = await page.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? { stillOpen: true, title: d.querySelector("h2")?.innerText ?? null } : { stillOpen: false }; });
      const afterEsc = await api("GET", "/seller/disputes?per_page=100", tok);
      const afterArr2 = afterEsc.j.data?.items ?? afterEsc.j.items ?? [];
      const afterOpen2 = (Array.isArray(afterArr2) ? afterArr2 : []).find((d) => d.id === open.id);
      out.disputes.escalateNotApplied = afterOpen2?.status ?? null;
    }
    await page.keyboard.press("Escape");
  }
  await ctx.close();
});

// ---------- 9. messages tab ----------
await section("messages", async () => {
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const { ctx, page } = await sellerCtx(tok);
  await page.goto(B + "/commerce.html?view=seller&tab=messages", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  out.messages = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { len: t.length, heading: document.querySelector("#suite-main h1")?.innerText ?? null, snippet: t.slice(0, 200).replace(/\n/g, " | ") };
  });
  await ctx.close();
});

// ---------- 10. cleanup ----------
await section("cleanup", async () => {
  // delete the test seller account (created in §4) via real API
  if (regTok) {
    const del = await api("DELETE", "/auth/account", regTok, { password: REG_PW });
    out.cleanup.sellerDelete = del.status;
    const relogin = await api("POST", "/auth/login", null, { email: REG_EMAIL, password: REG_PW });
    out.cleanup.sellerRelogin = relogin.status;
    const storeAfter = await api("GET", "/seller/store", regTok);
    out.cleanup.storeAfterDelete = storeAfter.status;
  }
  // verify no L48 residue on demo seller
  const login = await api("POST", "/auth/login", null, { email: sellers[0][1], password: DEMO_PW });
  const tok = login.j.data?.token;
  const prods = await api("GET", "/seller/products?search=L48B&per_page=10", tok);
  out.cleanup.l48ProductsLeft = JSON.stringify(prods.j).includes("L48B Test Product") ? "STILL PRESENT" : 0;
  const coupons = await api("GET", "/seller/coupons", tok);
  out.cleanup.l48CouponsLeft = (JSON.stringify(coupons.j).match(/L48/g) || []).length;
  const users = await api("GET", "/seller/orders?per_page=1", tok);
  out.cleanup.ordersApiOk = users.status;
});
await browser.close();
fs.writeFileSync(OUT + "l48b-extra.json", JSON.stringify(out, null, 2));
console.log("L48-B EXTRA done.");
console.log(JSON.stringify(out, null, 2).slice(0, 9000));
console.log("pageerrors:", out.errors.length, JSON.stringify(out.errors.slice(0, 8)));
