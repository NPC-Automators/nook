// L5-C follow-up probe (AUDIT ONLY). Corrects probe URLs found wrong in run 1
// (store/order/wishlist live on /commerce.html, not /) and drills into:
// bargain-rail prices, SuperDeals 390 overflow, protection tabs, inventory vs
// products low-stock counts, coupon-edit dropdown, IPR lookup, affiliate 731.
import { chromium } from "playwright-core";
import fs from "fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const BASE = "http://127.0.0.1:3000";
const R = { started: new Date().toISOString(), pages: {}, notes: [], errors: [] };
const seen = new Set();
const noteErr = (s) => { const k = s.slice(0, 150); if (!seen.has(k)) { seen.add(k); R.errors.push(s.slice(0, 300)); } };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

async function state(pg) {
  return await pg.evaluate(() => {
    const main = document.querySelector("#suite-main") || document.querySelector("main") || document.body;
    const txt = (main.innerText ?? "").replace(/\s+/g, " ").trim();
    return { url: location.href, title: document.title, h1: document.querySelector("h1")?.innerText?.trim() ?? "",
      h2s: [...document.querySelectorAll("h2")].map((h) => h.innerText.trim()).slice(0, 12),
      textLen: txt.length, text: txt.slice(0, 2200),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
}
async function shot(pg, n) { await pg.screenshot({ path: DIR + n + ".png" }).catch(() => {}); }
async function mkctx(w = 1280) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  return ctx;
}
async function probe(ctx, name, url, w = 1280, wait = 3500) {
  const pg = await ctx.newPage();
  pg.on("pageerror", (e) => noteErr(`${name} PAGEERROR: ` + String(e).split("\n")[0]));
  pg.on("console", (m) => { if (m.type() === "error" && !/huggingface|favicon|ERR_TUNNEL/i.test(m.text())) noteErr(`${name} CONSOLE: ` + m.text().slice(0, 200)); });
  await pg.setViewportSize({ width: w, height: 900 });
  await pg.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await pg.waitForTimeout(wait);
  const s = await state(pg);
  R.pages[`${name}@${w}`] = s;
  await shot(pg, `l5c2-${name}-${w}`);
  console.log(`${name}@${w}: h1="${s.h1}" len=${s.textLen} ovX=${s.overflowX}`);
  await pg.close().catch(() => {});
  return s;
}

const bctx = await mkctx();
await probe(bctx, "store-demo", BASE + "/commerce.html?view=store&id=demo-store", 1280, 5000);
await probe(bctx, "store-demo", BASE + "/commerce.html?view=store&id=demo-store", 390, 4000);
await probe(bctx, "store-loop2", BASE + "/commerce.html?view=store&id=loop2-demo-store", 1280, 5000);
await probe(bctx, "wishlist-nouser", BASE + "/commerce.html?view=wishlist", 1280);
await probe(bctx, "order-loggedout", BASE + "/commerce.html?view=order&id=NK-20261129-0041", 1280);

// bargain rail precise
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(5000);
  R.notes.push({ bargainRail: await pg.evaluate(() => {
    const rail = document.querySelector("#bargain-rail");
    if (!rail) return { present: false, railIds: [...document.querySelectorAll("[id*='rail']")].map((e) => e.id) };
    const head = rail.parentElement?.querySelector("h2, h3")?.innerText ?? "";
    const cards = [...rail.querySelectorAll("article, .mini-card")].map((c) => {
      const t = (c.innerText || "").replace(/\s+/g, " ");
      const m = t.match(/৳([\d,]+)/);
      return { price: m ? parseInt(m[1].replace(/,/g, ""), 10) : null, text: t.slice(0, 90) };
    });
    const over = cards.filter((c) => c.price !== null && c.price >= 500);
    const viewAll = rail.parentElement?.querySelector("a")?.getAttribute("href") ?? "";
    return { present: true, heading: head, cardCount: cards.length, over500: over, viewAll, sample: cards.slice(0, 5) };
  }) });
  console.log("bargain:", JSON.stringify(R.notes.at(-1).bargainRail).slice(0, 500));
  await pg.close();
}
// under-500 search page: any price >= 500 in results?
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/?max=499#catalogue", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(4500);
  R.notes.push({ under500Search: await pg.evaluate(() => {
    const t = (document.querySelector("#suite-main")?.innerText ?? document.body.innerText).replace(/\s+/g, " ");
    const prices = [...t.matchAll(/৳([\d,]+)/g)].map((m) => parseInt(m[1].replace(/,/g, ""), 10));
    return { textHead: t.slice(0, 600), priceCount: prices.length, over499: prices.filter((p) => p >= 500), maxPrice: Math.max(...prices) };
  }) });
  console.log("under500 search:", JSON.stringify(R.notes.at(-1).under500Search).slice(0, 400));
  await pg.close();
}
// SuperDeals 390 overflow offenders
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 390, height: 900 });
  await pg.goto(BASE + "/?department=deals", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(4500);
  R.notes.push({ sd390overflow: await pg.evaluate(() => {
    const iw = window.innerWidth;
    const bad = [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > iw + 1 && el.children.length <= 2)
      .slice(0, 12).map((el) => ({ tag: el.tagName, cls: String(el.className).slice(0, 60), right: Math.round(el.getBoundingClientRect().right), w: Math.round(el.getBoundingClientRect().width), txt: (el.innerText ?? "").slice(0, 60) }));
    return { innerW: iw, scrollW: document.documentElement.scrollWidth, offenders: bad };
  }) });
  console.log("sd390:", JSON.stringify(R.notes.at(-1).sd390overflow).slice(0, 600));
  await shot(pg, "l5c2-superdeals-390b");
  await pg.close();
}
// Protection tabs: click each
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=protection", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  const tabs = await pg.evaluate(() => [...document.querySelectorAll("button, a")].map((b) => (b.innerText || "").trim()).filter((t) => /shipping|returns|payments/i.test(t)));
  R.notes.push({ protectionTabs: tabs });
  for (const label of [...new Set(tabs)].slice(0, 4)) {
    const btn = await pg.$(`button:has-text("${label}"), a:has-text("${label}")`);
    if (btn) { await btn.click().catch(() => {}); await pg.waitForTimeout(1200);
      R.notes.push({ ["protectionTab:" + label]: (await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 900))) });
    }
  }
  console.log("protection tabs:", tabs);
  await shot(pg, "l5c2-protection-afterclick-1280");
  await pg.close();
}
// IPR lookup proper: inputs inside suite-main
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=ipr", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ iprInputs: await pg.evaluate(() => [...document.querySelectorAll("#suite-main input, #suite-main select, #suite-main button")].map((el) => ({ tag: el.tagName, type: el.type, name: el.name, ph: el.placeholder, txt: (el.innerText || "").trim().slice(0, 40) }))) });
  console.log("ipr inputs:", JSON.stringify(R.notes.at(-1).iprInputs).slice(0, 800));
  // find lookup input by placeholder/name containing ref/IPR/number
  const lookup = await pg.$("#suite-main input[placeholder*='NK-IPR' i], #suite-main input[name*='ref' i], #suite-main input[placeholder*='reference' i]");
  if (lookup) {
    await lookup.fill("NK-IPR-0000");
    const btn = await pg.$("#suite-main button[type='submit']");
    // click the submit nearest the lookup input instead: use form submit via Enter
    await lookup.press("Enter").catch(() => {});
    await pg.waitForTimeout(2500);
    R.notes.push({ iprLookupFakeRef: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1200)) });
    await shot(pg, "l5c2-ipr-lookup-1280");
  } else R.notes.push({ iprLookupFakeRef: "NO LOOKUP INPUT FOUND by ref/IPR selector" });
  await pg.close();
}
// affiliate 731 context
{
  const pg = await bctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3000);
  R.notes.push({ affiliate731: await pg.evaluate(() => {
    const els = [...document.querySelectorAll("#suite-main *")].filter((e) => /731 listings/.test(e.textContent ?? "") && e.children.length < 4);
    return els.slice(0, 3).map((e) => ({ tag: e.tagName, cls: String(e.className).slice(0, 50), txt: (e.innerText || "").slice(0, 200) }));
  }) });
  await pg.close();
}
await bctx.close();

// ---------- seller ----------
const sctx = await mkctx();
const sp = await sctx.newPage();
await sp.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(2500);
const db = await sp.$('[data-do="seller-demo-login"]');
if (db) { await db.click(); await sp.waitForTimeout(4000); }
await sp.close();

async function sprobe(name, url, w = 1280, wait = 3200) {
  const pg = await sctx.newPage();
  pg.on("pageerror", (e) => noteErr(`${name} PAGEERROR: ` + String(e).split("\n")[0]));
  await pg.setViewportSize({ width: w, height: 900 });
  await pg.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await pg.waitForTimeout(wait);
  const s = await state(pg);
  R.pages[`seller-${name}@${w}`] = s;
  await shot(pg, `l5c2-seller-${name}-${w}`);
  console.log(`seller-${name}@${w}: len=${s.textLen} ovX=${s.overflowX}`);
  await pg.close().catch(() => {});
  return pg;
}
// Low-stock counts: click filter chips on inventory + products
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=inventory", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const invAll = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? "");
  // try clicking the Low stock filter label/button
  const lowBtn = await pg.$("button:has-text('Low stock'), label:has-text('Low stock')");
  let invLow = "NO LOW-STOCK CONTROL FOUND";
  if (lowBtn) { await lowBtn.click().catch(() => {}); await pg.waitForTimeout(2000);
    // some filters need Apply
    const apply = await pg.$("button:has-text('Apply')");
    if (apply) { await apply.click().catch(() => {}); await pg.waitForTimeout(2000); }
    invLow = await pg.evaluate(() => ({ resultsLine: (document.querySelector(".seller-content")?.innerText ?? "").match(/(\d+) results/)?.[0] ?? "", rows: document.querySelectorAll(".seller-content table tbody tr").length, text: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 400) }));
  }
  await pg.goto(BASE + "/commerce.html?view=seller&tab=products", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const prodChips = await pg.evaluate(() => (document.querySelector(".seller-content")?.innerText ?? "").match(/Active: \d+.*?Out of stock: \d+/)?.[0] ?? "");
  const prodLowBtn = await pg.$("button:has-text('Low stock'), a:has-text('Low stock'), select");
  let prodLow = "NO LOW-STOCK CONTROL FOUND";
  if (prodLowBtn) { await prodLowBtn.click().catch(() => {}); await pg.waitForTimeout(2000);
    prodLow = await pg.evaluate(() => ({ rows: document.querySelectorAll(".seller-content table tbody tr").length, text: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 500) }));
  }
  R.notes.push({ followupA_counts: { invAll, invLow, prodChips, prodLow } });
  console.log("FUP-A:", JSON.stringify(R.notes.at(-1).followupA_counts).slice(0, 700));
  await shot(pg, "l5c2-products-lowstock-1280");
  await pg.close();
}
// Coupon edit via promotions sub=coupons
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=promotions&sub=coupons", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const info = await pg.evaluate(() => ({ btns: [...document.querySelectorAll(".seller-content button")].map((b) => (b.innerText || "").trim()).filter(Boolean), rows: document.querySelectorAll(".seller-content table tbody tr").length, text: (document.querySelector(".seller-content")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1000) }));
  R.notes.push({ promoCoupons: info });
  console.log("promo coupons:", JSON.stringify(info).slice(0, 600));
  const editBtn = await pg.$(".seller-content button:has-text('Edit')");
  if (editBtn) {
    await editBtn.click(); await pg.waitForTimeout(2500);
    R.notes.push({ couponEditModal: await pg.evaluate(() => {
      const dlg = document.querySelector("dialog[open], .modal.open, [role='dialog']");
      const sels = [...document.querySelectorAll("select")].map((s) => ({ name: s.name || s.id, options: s.options.length, first5: [...s.options].slice(0, 5).map((o) => o.textContent.trim()) }));
      return { dialogOpen: !!dlg, text: (dlg?.innerText ?? "").slice(0, 1000), selects: sels };
    }) });
    await shot(pg, "l5c2-coupon-edit-1280");
    console.log("coupon edit:", JSON.stringify(R.notes.at(-1).couponEditModal).slice(0, 700));
  } else R.notes.push({ couponEditModal: "NO EDIT BUTTON on promotions/coupons" });
  await pg.close();
}
// Order view as logged-in seller + Track button
{
  const pg = await sctx.newPage();
  await pg.setViewportSize({ width: 1280, height: 900 });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=orders", { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(3500);
  const nums = await pg.evaluate(() => [...new Set([...(document.querySelector(".seller-content")?.innerText ?? "").matchAll(/NK-\d+-\d+/g)].map((m) => m[0]))].slice(0, 3));
  R.notes.push({ sellerOrderNums: nums });
  if (nums[0]) {
    await pg.goto(`${BASE}/commerce.html?view=order&id=${nums[0]}`, { waitUntil: "domcontentloaded" });
    await pg.waitForTimeout(3500);
    const s = await state(pg);
    R.pages[`order-loggedin@${1280}`] = s;
    await shot(pg, "l5c2-order-loggedin-1280");
    console.log("order loggedin:", nums[0], "h1=", s.h1, "len=", s.textLen);
    R.notes.push({ orderLoggedinText: s.text.slice(0, 1500) });
    const track = await pg.$("button:has-text('Track order')");
    if (track) { await track.click(); await pg.waitForTimeout(2500);
      R.notes.push({ trackAfterClick: await pg.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 1500)) });
      await shot(pg, "l5c2-order-tracked-1280");
      console.log("track clicked");
    } else R.notes.push({ trackAfterClick: "NO TRACK BUTTON" });
  }
  await pg.close();
}
await sctx.close();
await browser.close();
fs.writeFileSync(DIR + "l5c-followup.json", JSON.stringify(R, null, 2));
console.log("DONE2 pages:", Object.keys(R.pages).length, "errors:", R.errors.length);
