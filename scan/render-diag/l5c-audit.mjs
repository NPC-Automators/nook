// L5-C fresh-eyes audit probe (AUDIT ONLY — no fixes, no seeding, no pushes).
// Renders Nook locally in Chromium vs :3000. Read-only except: Eva topic click
// (localStorage only), IPR lookup submit (read-only lookup), coupon-edit modal
// open (no save). Demo-seller one-click login reused (existing demo account).
import { chromium } from "playwright-core";
import fs from "fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const results = { started: new Date().toISOString(), pages: {}, errors: [], notes: [] };
const seenErr = new Set();
const noteErr = (s) => { const k = s.slice(0, 160); if (!seenErr.has(k)) { seenErr.add(k); results.errors.push(s.slice(0, 400)); } };

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

async function state(pg) {
  return await pg.evaluate(() => {
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    const txt = (main.innerText ?? "").replace(/\s+/g, " ").trim();
    const rails = [...document.querySelectorAll("h2, h3")].map((h) => h.innerText.trim()).filter(Boolean).slice(0, 30);
    const tables = [...document.querySelectorAll("table")].map((t) => ({ heads: [...t.querySelectorAll("thead th")].map((h) => h.innerText.trim()), rows: t.querySelectorAll("tbody tr").length }));
    const wide = [...document.querySelectorAll("body *")].filter((el) => el.scrollWidth > document.documentElement.clientWidth + 2 && el.children.length === 0).slice(0, 5).map((el) => `${el.tagName}.${String(el.className).slice(0, 40)} w=${el.scrollWidth} txt=${(el.innerText ?? "").slice(0, 60)}`);
    const deadHrefs = [...document.querySelectorAll("a[href='#'], a[href=''], button")].length;
    const imgs = [...document.querySelectorAll("img")];
    return {
      url: location.href, title: document.title,
      h1: document.querySelector("h1")?.innerText?.trim() ?? "",
      h2s: [...document.querySelectorAll("h2")].map((h) => h.innerText.trim()).slice(0, 15),
      rails, tables, textLen: txt.length, text: txt.slice(0, 2200),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      wide, deadHrefs, imgTotal: imgs.length,
      imgBroken: imgs.filter((i) => !i.complete || i.naturalWidth === 0).slice(0, 6).map((i) => (i.getAttribute("src") || "").slice(0, 110)),
      buttons: [...document.querySelectorAll("button")].map((b) => (b.innerText || "").trim()).filter(Boolean).slice(0, 40),
      links: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter((h) => h && !h.startsWith("http")).slice(0, 40),
    };
  });
}
async function shot(pg, name) { await pg.screenshot({ path: DIR + name + ".png" }).catch((e) => noteErr("SHOT FAIL " + name + ": " + e.message)); }

async function probe(ctx, name, url, width, wait = 3500) {
  const pg = await ctx.newPage();
  pg.on("pageerror", (e) => noteErr(`${name}@${width} PAGEERROR: ` + String(e).split("\n")[0]));
  pg.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon/i.test(m.text())) noteErr(`${name}@${width} CONSOLE: ` + m.text().slice(0, 200)); });
  pg.on("requestfailed", (r) => { if (!/huggingface|favicon/i.test(r.url())) noteErr(`${name}@${width} REQFAIL: ` + r.url().slice(0, 120)); });
  await pg.setViewportSize({ width, height: 900 });
  try {
    await pg.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await pg.waitForTimeout(wait);
    const s = await state(pg);
    results.pages[`${name}@${width}`] = s;
    await shot(pg, `l5c-${name}-${width}`);
    console.log(`${name}@${width}: h1="${s.h1}" len=${s.textLen} ovX=${s.overflowX} brokenImg=${s.imgBroken.length}`);
    await pg.close().catch(() => {});
    return s;
  } catch (e) {
    results.pages[`${name}@${width}`] = { url, error: String(e).slice(0, 300) };
    console.log(`${name}@${width}: ERROR ${String(e).slice(0, 120)}`);
    await pg.close().catch(() => {});
    return null;
  }
}

// ---------- buyer, logged out ----------
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await probe(bctx, "home", BASE + "/", 1280, 5000);
await probe(bctx, "home", BASE + "/", 390, 4000);
await probe(bctx, "superdeals", BASE + "/?department=deals", 1280);
await probe(bctx, "superdeals", BASE + "/?department=deals", 390);
await probe(bctx, "under500", BASE + "/?max=499#catalogue", 1280);
await probe(bctx, "wholesale-static", BASE + "/w/wholesale-beauty.html", 1280);
await probe(bctx, "wholesale-cat", BASE + "/commerce.html?view=wholesale-cat&dept=beauty", 1280);
await probe(bctx, "wholesale-cat", BASE + "/commerce.html?view=wholesale-cat&dept=beauty", 390);
await probe(bctx, "affiliate", BASE + "/commerce.html?view=affiliate", 1280);
await probe(bctx, "affiliate", BASE + "/commerce.html?view=affiliate", 390);
await probe(bctx, "ipr", BASE + "/commerce.html?view=ipr", 1280);
await probe(bctx, "help", BASE + "/commerce.html?view=help", 1280);
await probe(bctx, "help-eva", BASE + "/commerce.html?view=help&section=eva", 1280);
await probe(bctx, "returns-policy", BASE + "/commerce.html?view=returns-policy", 1280);
await probe(bctx, "protection", BASE + "/commerce.html?view=protection", 1280);
await probe(bctx, "transparency", BASE + "/commerce.html?view=transparency", 1280);
await probe(bctx, "store-demo", BASE + "/?view=store&id=demo-store", 1280);
await probe(bctx, "store-loop2", BASE + "/?view=store&id=loop2-demo-store", 1280);
await probe(bctx, "store-loop2", BASE + "/?view=store&id=loop2-demo-store", 390);
await probe(bctx, "order-track-loggedout", BASE + "/?view=order&id=NK-20261129-0038", 1280);
await probe(bctx, "wishlist", BASE + "/?view=wishlist", 1280);

// home rail detail: Under-500 rail card prices
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(5000);
  results.notes.push({ under500Rail: await pg.evaluate(() => {
    const rail = document.querySelector("#bargain-rail");
    if (!rail) return { present: false };
    const cards = [...rail.querySelectorAll("article, .mini-card, a")].map((c) => (c.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120));
    const prices = [...rail.innerText.matchAll(/৳[\d,]+/g)].map((m) => m[0]);
    const over500 = prices.filter((p) => parseInt(p.replace(/[৳,]/g, ""), 10) >= 500);
    return { present: true, heading: (rail.closest("section")?.querySelector("h2")?.innerText ?? ""), cardCount: cards.length, prices: prices.slice(0, 20), over500, sample: cards.slice(0, 4) };
  }) });
  await pg.close();
  console.log("under500 rail:", JSON.stringify(results.notes.at(-1).under500Rail).slice(0, 400));
}
// Eva: click a topic chip, capture answer
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=help&section=eva", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  const chip = await pg.$("[data-eva-topic]");
  if (chip) {
    const label = await chip.innerText();
    await chip.click(); await pg.waitForTimeout(2500);
    results.notes.push({ evaTopic: label, evaLog: await pg.evaluate(() => (document.querySelector("[data-eva-log]")?.innerText ?? "").slice(0, 1200)) });
    console.log("EVA topic:", label, "->", (results.notes.at(-1).evaLog || "").slice(-300));
  } else results.notes.push({ evaTopic: "NO TOPIC BUTTON FOUND" });
  await shot(pg, "l5c-eva-after-topic-1280");
  await pg.close();
}
// IPR lookup: fill + submit if a form exists
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  const info = await pg.evaluate(() => ({ inputs: [...document.querySelectorAll("input,select")].map((i) => ({ type: i.type, name: i.name, ph: i.placeholder })), btns: [...document.querySelectorAll("button")].map((b) => b.innerText.trim()) }));
  results.notes.push({ iprForm: info });
  const input = await pg.$("input[type='search'], input[name='q'], input[placeholder*='earch' i], input");
  if (input) {
    await input.fill("Nike"); 
    const btn = await pg.$("button[type='submit']");
    if (btn) { await btn.click(); await pg.waitForTimeout(3000); }
    results.notes.push({ iprLookupResult: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).replace(/\s+/g, " ").slice(0, 1500)) });
    await shot(pg, "l5c-ipr-lookup-1280");
    console.log("IPR lookup done");
  }
  await pg.close();
}
await bctx.close();

// ---------- seller, demo login ----------
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
sp.on("pageerror", (e) => noteErr("seller PAGEERROR: " + String(e).split("\n")[0]));
sp.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon/i.test(m.text())) noteErr("seller CONSOLE: " + m.text().slice(0, 200)); });
await sp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(2500);
const demoBtn = await sp.$('[data-do="seller-demo-login"]');
results.notes.push({ demoLoginBtn: !!demoBtn });
if (demoBtn) { await demoBtn.click(); await sp.waitForTimeout(4000); }
console.log("seller login:", !!demoBtn);
await sp.close();

async function sprobe(name, url, width = 1280, wait = 3000) {
  const pg = await sctx.newPage();
  pg.on("pageerror", (e) => noteErr(`${name}@${width} PAGEERROR: ` + String(e).split("\n")[0]));
  pg.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon/i.test(m.text())) noteErr(`${name}@${width} CONSOLE: ` + m.text().slice(0, 200)); });
  await pg.setViewportSize({ width, height: 900 });
  await pg.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await pg.waitForTimeout(wait);
  const s = await state(pg);
  results.pages[`seller-${name}@${width}`] = s;
  await shot(pg, `l5c-seller-${name}-${width}`);
  console.log(`seller-${name}@${width}: h1="${s.h1}" len=${s.textLen} ovX=${s.overflowX} tables=${JSON.stringify(s.tables.map((t) => t.rows))}`);
  await pg.close();
}
for (const sub of ["find", "analysis", "api", "financial"]) await sprobe(`ds-${sub}`, `${BASE}/commerce.html?view=seller&tab=ds-centre&sub=${sub}`);
await sprobe("ds-centre", `${BASE}/commerce.html?view=seller&tab=ds-centre`);
await sprobe("b2b", `${BASE}/commerce.html?view=seller&tab=b2b`);
await sprobe("b2b", `${BASE}/commerce.html?view=seller&tab=b2b`, 390);
await sprobe("affiliate-tab", `${BASE}/commerce.html?view=seller&tab=affiliate`);
await sprobe("guides", `${BASE}/commerce.html?view=seller&tab=guides`);
await sprobe("guides", `${BASE}/commerce.html?view=seller&tab=guides`, 390);
await sprobe("campaigns", `${BASE}/commerce.html?view=seller&tab=campaigns`);
for (const sub of ["coupons", "sale", "bundles", "campaigns", "follow", "coins"]) await sprobe(`promo-${sub}`, `${BASE}/commerce.html?view=seller&tab=promotions&sub=${sub}`);
await sprobe("messages", `${BASE}/commerce.html?view=seller&tab=messages`);
await sprobe("drafts", `${BASE}/commerce.html?view=seller&tab=drafts`);
await sprobe("abandoned", `${BASE}/commerce.html?view=seller&tab=abandoned`);
await sprobe("inventory", `${BASE}/commerce.html?view=seller&tab=inventory`);
await sprobe("products", `${BASE}/commerce.html?view=seller&tab=products`);
await sprobe("diagnosis", `${BASE}/commerce.html?view=seller&tab=products&sub=diagnosis`);
await sprobe("adminsearch", `${BASE}/commerce.html?view=seller&adminq=earrings`);

// Follow-up (a): Inventory Low-stock count vs Products chip count
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=inventory", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const inv = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 2500));
  await pg.goto(BASE + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const prod = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 2500));
  results.notes.push({ followupA: { inventoryText: inv, productsText: prod } });
  console.log("FOLLOWUP-A inv:", inv.slice(0, 300), "\nprod:", prod.slice(0, 300));
  await pg.close();
}
// Follow-up (b2): coupon-edit product dropdown option count vs total products
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=discounts", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const before = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 800));
  // click first Edit button if present
  const editBtn = await pg.$("button:has-text('Edit'), a:has-text('Edit')");
  let editInfo = { editBtn: !!editBtn };
  if (editBtn) {
    await editBtn.click(); await pg.waitForTimeout(2500);
    editInfo.modal = await pg.evaluate(() => {
      const dlg = document.querySelector("dialog[open], .modal.open, [role='dialog']");
      const sels = [...document.querySelectorAll("dialog[open] select, .modal.open select, select")].map((s) => ({ name: s.name, options: s.options.length, first: [...s.options].slice(0, 5).map((o) => o.textContent.trim()) }));
      return { dialogOpen: !!dlg, dialogText: (dlg?.innerText ?? document.body.innerText).slice(0, 900), selects: sels };
    });
    await shot(pg, "l5c-coupon-edit-1280");
  }
  results.notes.push({ followupB_couponEdit: { before, ...editInfo } });
  console.log("coupon edit:", JSON.stringify(editInfo).slice(0, 600));
  await pg.close();
}
// Follow-up (b3): adminSearch scope — search a term matching many products, count results vs page size
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&adminq=dress", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  results.notes.push({ followupB_adminSearch: await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 2000)) });
  await shot(pg, "l5c-adminsearch-dress-1280");
  await pg.close();
}
// Order tracking as logged-in seller/buyer: open seller orders, take first order number, visit buyer order view
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const orders = await pg.evaluate(() => {
    const t = (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ");
    const nums = [...t.matchAll(/NK-\d+-\d+/g)].map((m) => m[0]);
    return { text: t.slice(0, 1200), orderNums: [...new Set(nums)].slice(0, 5) };
  });
  results.notes.push({ sellerOrders: orders });
  if (orders.orderNums[0]) {
    await pg.goto(`${BASE}/?view=order&id=${orders.orderNums[0]}`, { waitUntil: "domcontentloaded" });
    await pg.waitForTimeout(3500);
    const s = await state(pg);
    results.pages[`order-track-loggedin@1280`] = s;
    await shot(pg, "l5c-order-track-loggedin-1280");
    console.log("order track loggedin:", orders.orderNums[0], "h1=", s.h1, "len=", s.textLen);
  }
  await pg.close();
}
await sctx.close();

await browser.close();
fs.writeFileSync(DIR + "l5c-audit.json", JSON.stringify(results, null, 2));
console.log("DONE pages:", Object.keys(results.pages).length, "errors:", results.errors.length);
