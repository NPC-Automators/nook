// L4-B seller-side full audit probe (AUDIT ONLY — creates one test product +
// one test coupon, then deletes both; walks registration as a fresh test
// account as instructed). Render-verified in Chromium vs local :3000.
import { chromium } from "playwright-core";
import fs from "fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const results = { started: new Date().toISOString(), tabs: {}, deep: {}, errors: [], reg: {}, mobile: {} };
const errors = [];
const seenErr = new Set();
const noteErr = (s) => { const k = s.slice(0, 160); if (!seenErr.has(k)) { seenErr.add(k); errors.push(s.slice(0, 400)); } };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => noteErr("PAGEERROR: " + String(e).split("\n")[0]));
page.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon/i.test(m.text())) noteErr("CONSOLE: " + m.text().slice(0, 200)); });
page.on("requestfailed", (r) => { if (!/huggingface|favicon/i.test(r.url())) noteErr("REQFAIL: " + r.url().slice(0, 120) + " " + (r.failure()?.errorText ?? "")); });

async function state(pg) {
  return await pg.evaluate(() => {
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    const txt = (main.innerText ?? "").replace(/\s+/g, " ").trim();
    const contentEl = document.querySelector(".seller-content");
    const contentTxt = contentEl ? (contentEl.innerText ?? "").replace(/\s+/g, " ").trim() : "";
    const tables = [...document.querySelectorAll(".seller-content table, #suite-main table")].map((t) => ({
      heads: [...t.querySelectorAll("thead th")].map((h) => h.innerText.trim()),
      rows: t.querySelectorAll("tbody tr").length,
    }));
    const wide = [...document.querySelectorAll("body *")].filter((el) => el.scrollWidth > document.documentElement.clientWidth + 2 && el.children.length === 0).slice(0, 5).map((el) => `${el.tagName}.${String(el.className).slice(0, 40)} w=${el.scrollWidth} txt=${(el.innerText ?? "").slice(0, 50)}`);
    return {
      url: location.href,
      h1: document.querySelector("h1")?.innerText?.trim() ?? "",
      h2s: [...document.querySelectorAll("h2")].map((h) => h.innerText.trim()),
      tables,
      textLen: txt.length,
      text: txt.slice(0, 1800),
      contentLen: contentTxt.length,
      contentText: contentTxt.slice(0, 3000),
      sellerLayout: !!document.querySelector(".seller-layout"),
      sidebarLinks: document.querySelectorAll(".seller-sidebar a").length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      wide,
      modalOpen: !!document.querySelector("dialog[open], .modal.open, [role='dialog']"),
      notify: (document.querySelector(".notify, .toast, [role='status']")?.innerText ?? "").slice(0, 200),
    };
  });
}

async function shot(pg, name) {
  await pg.screenshot({ path: DIR + name + ".png" }).catch((e) => noteErr("SHOT FAIL " + name + ": " + e.message));
}

// ---- login as demo seller ----
await page.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
const demoBtn = await page.$('[data-do="seller-demo-login"]');
results.deep.demoLoginBtn = !!demoBtn;
if (!demoBtn) { results.deep.loginFail = await state(page); await shot(page, "l4b-login-fail-1280"); }
else {
  await demoBtn.click();
  await page.waitForTimeout(4000);
  const s = await state(page);
  results.deep.afterLogin = { url: s.url, h1: s.h1, text: s.text.slice(0, 500) };
  await shot(page, "l4b-overview-1280");
}

// ---- tab sweep ----
const TABS = ["overview", "notifications", "products", "inventory", "orders", "returns", "drafts", "abandoned", "messages", "customers", "reviews", "analytics", "promotions", "marketing", "discounts", "campaigns", "affiliate", "store-profile", "verification", "store-categories", "collections", "content", "markets", "finances", "shipping", "payments", "performance", "staff", "domains", "settings", "online-store", "pos", "b2b", "apps", "guides", "ds-centre", "developer"];
for (const tab of TABS) {
  await page.goto(`${BASE}/commerce.html?view=seller&tab=${tab}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2800);
  let s = await state(page);
  if (s.textLen === 0) { // retry once — blank render must be confirmed, not a timing flake
    await page.waitForTimeout(2500);
    s = await state(page);
    results.tabs[tab + "-retry"] = s;
  }
  results.tabs[tab] = s;
  await shot(page, `l4b-${tab}-1280`);
  console.log(`TAB ${tab}: h1="${s.h1}" tables=${JSON.stringify(s.tables.map((t) => t.rows))} overflowX=${s.overflowX} textLen=${s.textLen}`);
}
// promotions subs
for (const sub of ["coupons", "sale", "bundles", "campaigns", "follow", "coins"]) {
  await page.goto(`${BASE}/commerce.html?view=seller&tab=promotions&sub=${sub}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const s = await state(page);
  results.tabs["promotions-" + sub] = s;
  await shot(page, `l4b-promotions-${sub}-1280`);
  console.log(`PROMO ${sub}: h2=${JSON.stringify(s.h2s)} tables=${JSON.stringify(s.tables.map((t) => t.rows))}`);
}
// ds-centre subs
for (const sub of ["find", "analysis", "api", "financial"]) {
  await page.goto(`${BASE}/commerce.html?view=seller&tab=ds-centre&sub=${sub}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const s = await state(page);
  results.tabs["ds-" + sub] = s;
  await shot(page, `l4b-ds-${sub}-1280`);
  console.log(`DS ${sub}: textLen=${s.textLen} h2=${JSON.stringify(s.h2s)}`);
}
// IPR + affiliate standalone views
for (const v of ["ipr", "affiliate"]) {
  await page.goto(`${BASE}/commerce.html?view=${v}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const s = await state(page);
  results.tabs["view-" + v] = s;
  await shot(page, `l4b-view-${v}-1280`);
  console.log(`VIEW ${v}: h1="${s.h1}" textLen=${s.textLen}`);
}
fs.writeFileSync(DIR + "l4b-seller-audit.json", JSON.stringify({ ...results, errors, interim: "sweep-done" }, null, 2));
console.log("INTERIM JSON WRITTEN");

// ---- deep dive 1: product create WITH image upload, edit, delete ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const before = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  results.deep.productsBefore = { rows: (await page.$$("table tbody tr")).length, hasTestProduct: before.includes("L4B Audit Test") };
  const addBtn = await page.$('button[data-do="seller-product-edit"]');
  results.deep.addProductBtn = !!addBtn;
  if (addBtn) {
    await addBtn.click();
    await page.waitForTimeout(1500);
    const modalInfo = await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']") || document.body;
      const form = document.querySelector("form[data-form='seller-product']");
      return { modalText: (dlg.innerText ?? "").slice(0, 400), hasForm: !!form,
        fields: form ? [...form.querySelectorAll("input,select,textarea")].map((e) => e.name + ":" + e.type).slice(0, 25) : [] };
    });
    results.deep.productModal = modalInfo;
    await shot(page, "l4b-product-create-modal-1280");
    const form = await page.$("form[data-form='seller-product']");
    const fl = (sel) => page.locator("form[data-form='seller-product'] " + sel);
    if (form) {
      await fl("input[name='name']").fill("L4B Audit Test Product Do Not Buy");
      await fl("input[name='brand']").fill("No Brand");
      const fileInput = fl("input[name='photoFile']");
      await fileInput.setInputFiles(DIR + "l4b-test-product.png");
      await page.waitForTimeout(800);
      // price lives on tab 2 (hidden panel) — switch tabs first
      await page.locator("[data-ptab-btn='price']").click();
      await page.waitForTimeout(400);
      await fl("input[name='price']").fill("499");
      await page.locator("[data-ptab-btn='basic']").click();
      await page.waitForTimeout(300);
      await shot(page, "l4b-product-create-filled-1280");
      await fl("button.solid[type='submit'], button.solid:not([type='button'])").first().click().catch(async () => {
        await page.evaluate(() => { const f = document.querySelector("form[data-form='seller-product']"); f?.requestSubmit(); });
      });
      await page.waitForTimeout(4000);
      const after = await state(page);
      results.deep.productCreate = { notify: after.notify, modalOpen: after.modalOpen, textHasTest: after.text.includes("L4B Audit Test"), text: after.text.slice(0, 600) };
      await shot(page, "l4b-product-create-after-1280");
      // reload list, check it is there + image present
      await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
      const list = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("table tbody tr")];
        const hit = rows.find((r) => r.innerText.includes("L4B Audit Test"));
        return { rows: rows.length, found: !!hit, hitText: hit ? hit.innerText.replace(/\s+/g, " ").slice(0, 300) : "", hasImg: !!hit?.querySelector("img") };
      });
      results.deep.productListAfterCreate = list;
      await shot(page, "l4b-products-after-create-1280");
      // edit modal on the test product (verify images render in edit)
      if (list.found) {
        const editBtn = await page.evaluate(() => {
          const rows = [...document.querySelectorAll("table tbody tr")];
          const hit = rows.find((r) => r.innerText.includes("L4B Audit Test"));
          const b = hit?.querySelector("[data-do='seller-product-edit']");
          if (b) { b.click(); return true; } return false;
        });
        await page.waitForTimeout(1500);
        const editState = await page.evaluate(() => {
          const form = document.querySelector("form[data-form='seller-product']");
          return { open: !!form, imgs: form ? [...form.querySelectorAll("img")].map((i) => i.src.slice(0, 120)) : [] };
        });
        results.deep.productEdit = { clicked: editBtn, ...editState };
        await shot(page, "l4b-product-edit-1280");
        await page.keyboard.press("Escape");
        await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
        await page.waitForTimeout(800);
        // delete the test product via UI
        const del = await page.evaluate(() => {
          const rows = [...document.querySelectorAll("table tbody tr")];
          const hit = rows.find((r) => r.innerText.includes("L4B Audit Test"));
          const b = [...(hit?.querySelectorAll("button") ?? [])].find((x) => /delete/i.test(x.innerText));
          if (b) { b.click(); return b.getAttribute("data-do") + " | " + b.innerText; } return null;
        });
        await page.waitForTimeout(1500);
        const delState = await state(page);
        results.deep.productDelete = { clicked: del, modalOpen: delState.modalOpen, modalText: delState.text.slice(0, 300), notify: delState.notify };
        await shot(page, "l4b-product-delete-1280");
        // confirm dialog if any
        const confirmBtn = await page.$("dialog[open] button.solid, [role='dialog'] button.solid");
        if (confirmBtn) { await confirmBtn.click(); await page.waitForTimeout(3000); }
        await page.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(3000);
        const gone = await page.evaluate(() => ({ stillThere: (document.querySelector("#suite-main")?.innerText ?? "").includes("L4B Audit Test"), rows: document.querySelectorAll("table tbody tr").length }));
        results.deep.productDeleteVerify = gone;
        await shot(page, "l4b-products-after-delete-1280");
      }
    }
  }
  console.log("PRODUCT DEEP:", JSON.stringify(results.deep.productCreate), JSON.stringify(results.deep.productListAfterCreate), JSON.stringify(results.deep.productDeleteVerify));
}

// ---- deep dive 2: seller dispute modal (observe only — no reply/escalate sent) ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=returns`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const ret = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("table tbody tr")];
    return { tables: [...document.querySelectorAll("table")].map((t) => t.querySelectorAll("tbody tr").length), text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 900) };
  });
  results.deep.returns = ret;
  const opened = await page.evaluate(() => {
    const b = document.querySelector("[data-do='seller-dispute']");
    if (b) { b.click(); return true; } return false;
  });
  await page.waitForTimeout(2500);
  const d = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
    const t = dlg ? dlg.innerText : "";
    return { opened: !!dlg, text: t.replace(/\s+/g, " ").slice(0, 1500),
      hasReplyForm: !!document.querySelector("form[data-form='seller-dispute-reply']"),
      hasCounterOffer: !!document.querySelector("form[data-form='seller-dispute-refund']"),
      hasResolve: !!document.querySelector("form[data-form='seller-dispute-accept']"),
      hasReject: !!document.querySelector("form[data-form='seller-dispute-reject']"),
      hasEscalate: !!document.querySelector("[data-do='seller-dispute-escalate']"),
      clock5day: /5-day/.test(t) };
  });
  results.deep.disputeModal = { clicked: opened, ...d };
  await shot(page, "l4b-seller-dispute-modal-1280");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
  console.log("DISPUTE:", JSON.stringify(d).slice(0, 800));
}

// ---- deep dive 3: finances detail ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=finances`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const f = await page.evaluate(() => {
    const metrics = [...document.querySelectorAll(".metric-grid .metric")].map((m) => m.innerText.replace(/\s+/g, " | "));
    const wRows = [...document.querySelectorAll("table tbody tr")].map((r) => r.innerText.replace(/\s+/g, " | ").slice(0, 160));
    const cancelBtns = [...document.querySelectorAll("[data-do='seller-withdrawal-cancel']")].length;
    const withdrawBtn = !!document.querySelector("[data-do='seller-withdraw']");
    return { metrics, withdrawals: wRows, cancelBtns, withdrawBtn, text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 1200) };
  });
  results.deep.finances = f;
  console.log("FINANCES:", JSON.stringify(f.metrics), "withdrawals:", f.withdrawals.length, "cancelBtns:", f.cancelBtns);
}

// ---- deep dive 4: coupon create -> preview/share -> delete ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=discounts`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const before = await page.evaluate(() => ({ rows: document.querySelectorAll("table tbody tr").length, text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 900) }));
  results.deep.couponsBefore = before;
  const newBtn = await page.$("[data-do='seller-coupon-new']");
  results.deep.couponNewBtn = !!newBtn;
  if (newBtn) {
    await newBtn.click();
    await page.waitForTimeout(1200);
    const form = await page.$("form[data-form='seller-coupon']");
    const cf = (sel) => page.locator("form[data-form='seller-coupon'] " + sel);
    if (form) {
      await cf("input[name='code']").fill("L4BTEST10");
      await cf("input[name='percent']").fill("10");
      await cf("input[name='minimum']").fill("0");
      await cf("input[name='maxDiscount']").fill("0");
      await cf("button.solid").click();
      await page.waitForTimeout(3500);
      const after = await state(page);
      results.deep.couponCreate = { notify: after.notify, textHas: after.text.includes("L4BTEST10"), text: after.text.slice(0, 700) };
      await shot(page, "l4b-coupon-after-create-1280");
      // row detail: Used count, Select flag, preview/share
      const row = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("table tbody tr")];
        const hit = rows.find((r) => r.innerText.includes("L4BTEST10"));
        return hit ? { text: hit.innerText.replace(/\s+/g, " | "), actions: [...hit.querySelectorAll("button")].map((b) => b.innerText.trim()) } : null;
      });
      results.deep.couponRow = row;
      // share/preview modal
      const shared = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("table tbody tr")];
        const hit = rows.find((r) => r.innerText.includes("L4BTEST10"));
        const b = [...(hit?.querySelectorAll("button") ?? [])].find((x) => /share|preview/i.test(x.innerText));
        if (b) { b.click(); return b.innerText; } return null;
      });
      await page.waitForTimeout(1200);
      const shareState = await page.evaluate(() => {
        const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
        return { open: !!dlg, text: dlg ? dlg.innerText.replace(/\s+/g, " ").slice(0, 500) : "" };
      });
      results.deep.couponShare = { clicked: shared, ...shareState };
      await shot(page, "l4b-coupon-share-1280");
      await page.keyboard.press("Escape");
      await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
      await page.waitForTimeout(500);
      // delete the test coupon
      const del = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("table tbody tr")];
        const hit = rows.find((r) => r.innerText.includes("L4BTEST10"));
        const b = [...(hit?.querySelectorAll("button") ?? [])].find((x) => /delete/i.test(x.innerText));
        if (b) { b.click(); return b.getAttribute("data-do"); } return null;
      });
      await page.waitForTimeout(3000);
      const delState = await state(page);
      results.deep.couponDelete = { clicked: del, notify: delState.notify, stillThere: delState.text.includes("L4BTEST10") };
      await shot(page, "l4b-coupon-after-delete-1280");
      console.log("COUPON:", JSON.stringify(results.deep.couponCreate), JSON.stringify(row), JSON.stringify(results.deep.couponDelete));
    }
  }
}

// ---- deep dive 5: sale modal (promotions > sale) + campaigns ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=promotions&sub=sale`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const sale = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")].map((b) => b.innerText.trim()).filter(Boolean);
    return { text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 800), btns: btns.slice(0, 30) };
  });
  results.deep.saleTab = sale;
  const saleBtn = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /create sale|new sale|start sale/i.test(x.innerText));
    if (b) { b.click(); return b.innerText; } return null;
  });
  await page.waitForTimeout(1200);
  const saleModal = await page.evaluate(() => {
    const dlg = document.querySelector("dialog[open]") || document.querySelector("[role='dialog']");
    return { clicked: true, open: !!dlg, text: dlg ? dlg.innerText.replace(/\s+/g, " ").slice(0, 1200) : "",
      deptOptions: dlg ? [...dlg.querySelectorAll("select option")].map((o) => o.innerText.trim()) : [] };
  });
  results.deep.saleModal = { clicked: saleBtn, ...saleModal };
  await shot(page, "l4b-sale-modal-1280");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector("[data-do='modal-close']")?.click());
  await page.goto(`${BASE}/commerce.html?view=seller&tab=campaigns`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  results.deep.campaignsTab = await state(page);
  await shot(page, "l4b-campaigns-1280");
  console.log("SALE MODAL:", JSON.stringify(saleModal).slice(0, 600));
}

// ---- deep dive 6: DS Centre mini-cards hydration ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=ds-centre`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const ds = await page.evaluate(() => {
    const cards = [...document.querySelectorAll(".ds-card, [class*='card'], article")].map((c) => c.innerText.replace(/\s+/g, " ").slice(0, 120));
    return { cardCount: cards.length, cards: cards.slice(0, 30), text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 1000) };
  });
  results.deep.dsCentre = ds;
  console.log("DS:", ds.cardCount, "cards");
}

// ---- deep dive 7: settings notification prefs + verification ----
{
  await page.goto(`${BASE}/commerce.html?view=seller&tab=settings`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  results.deep.settings = await state(page);
  await shot(page, "l4b-settings-1280");
  await page.goto(`${BASE}/commerce.html?view=seller&tab=verification`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  results.deep.verification = await state(page);
  await shot(page, "l4b-verification-1280");
  await page.goto(`${BASE}/commerce.html?view=seller&tab=notifications`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  const notif = await state(page);
  results.deep.notifications = notif;
  const bell = await page.evaluate(() => {
    const a = [...document.querySelectorAll("a")].find((x) => /Notifications/.test(x.innerText));
    return a ? a.innerText.trim() : null;
  });
  results.deep.notificationsBell = bell;
  console.log("NOTIF bell:", bell, "| rows:", JSON.stringify(notif.tables));
}

// ---- 390px mobile pass (fresh context, demo login again) ----
{
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mp = await mctx.newPage();
  mp.on("pageerror", (e) => noteErr("M-PAGEERROR: " + String(e).split("\n")[0]));
  await mp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await mp.waitForTimeout(2500);
  const db = await mp.$('[data-do="seller-demo-login"]');
  if (db) { await db.click(); await mp.waitForTimeout(4000); }
  for (const tab of ["overview", "products", "finances", "returns", "discounts", "settings"]) {
    await mp.goto(`${BASE}/commerce.html?view=seller&tab=${tab}`, { waitUntil: "domcontentloaded" });
    await mp.waitForTimeout(2800);
    const s = await state(mp);
    results.mobile[tab] = s;
    await shot(mp, `l4b-${tab}-390`);
    console.log(`MOBILE ${tab}: overflowX=${s.overflowX} wide=${JSON.stringify(s.wide)}`);
  }
  await mctx.close();
}

// ---- registration walk as fresh test account (fresh context, logged out) ----
{
  const rctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const rp = await rctx.newPage();
  rp.on("pageerror", (e) => noteErr("R-PAGEERROR: " + String(e).split("\n")[0]));
  await rp.goto(BASE + "/commerce.html?view=seller-register", { waitUntil: "domcontentloaded" });
  await rp.waitForTimeout(2500);
  const stepOf = async () => await rp.evaluate(() => {
    const on = document.querySelector(".seller-steps .on")?.innerText?.trim() ?? "";
    return { on, text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 700) };
  });
  results.reg.step1 = await stepOf();
  await shot(rp, "l4b-register-step1-1280");
  const fill = async (sel, val) => { const el = await rp.$(sel); if (el) await el.fill(val); return !!el; };
  const f1 = {
    name: await fill("input[name='name']", "L4B Audit Tester"),
    email: await fill("input[name='email']", "l4b-audit-test@nook.demo"),
    phone: await fill("input[name='phone']", "01700000001"),
    pass: await fill("input[name='password']", "AuditPass123"),
    pass2: await fill("input[name='passwordConfirm']", "AuditPass123"),
  };
  results.reg.step1fill = f1;
  await rp.locator("form[data-form='seller-register'] button.solid").click();
  await rp.waitForTimeout(2000);
  results.reg.step2 = await stepOf();
  await shot(rp, "l4b-register-step2-1280");
  await rp.locator("form[data-form='seller-register'] button.solid").click();
  await rp.waitForTimeout(2000);
  results.reg.step3 = await stepOf();
  await shot(rp, "l4b-register-step3-1280");
  // step 3: agree checkbox
  const agree = await rp.$("input[name='agreed']");
  if (agree) await agree.check();
  await rp.locator("form[data-form='seller-register'] button.solid").click();
  await rp.waitForTimeout(2000);
  results.reg.step4 = await stepOf();
  await shot(rp, "l4b-register-step4-1280");
  await fill("input[name='storeName']", "L4B Audit Store");
  await rp.locator("form[data-form='seller-register'] button.solid").click();
  await rp.waitForTimeout(2000);
  results.reg.step5 = await stepOf();
  await shot(rp, "l4b-register-step5-1280");
  await fill("input[name='payoutMobile']", "01700000001");
  await rp.locator("form[data-form='seller-register'] button.solid").click();
  await rp.waitForTimeout(4000);
  results.reg.step6 = await stepOf();
  await shot(rp, "l4b-register-step6-1280");
  // KYC step: observe only (skip option noted, no docs uploaded)
  const kyc = await rp.evaluate(() => ({
    skipBtn: !!document.querySelector("[data-do='seller-kyc-skip']"),
    text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 800),
    loggedIn: !!localStorage.getItem("nook-token"),
  }));
  results.reg.kycStep = kyc;
  // verify the new store exists in seller center
  await rp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await rp.waitForTimeout(3000);
  results.reg.sellerCenterAfter = await rp.evaluate(() => ({
    text: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 500),
  }));
  await shot(rp, "l4b-register-sellercenter-1280");
  await rctx.close();
  console.log("REG:", JSON.stringify({ s1: results.reg.step1?.on, s2: results.reg.step2?.on, s3: results.reg.step3?.on, s4: results.reg.step4?.on, s5: results.reg.step5?.on, s6: results.reg.step6?.on, kycSkip: kyc.skipBtn }));
}

results.errors = errors;
results.finished = new Date().toISOString();
fs.writeFileSync(DIR + "l4b-seller-audit.json", JSON.stringify(results, null, 2));
console.log("ERRORS:", JSON.stringify(errors.slice(0, 20), null, 1));
console.log("WROTE l4b-seller-audit.json");
await browser.close();
