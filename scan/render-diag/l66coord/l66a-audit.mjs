// L66-A buyer audit: (1) home "See preview" dead-button carry-over from Loop 25,
// (2) re-verify Loop 25 F1 buyer fixes, (3) fresh buyer flow + sweep EN/BN 1280/390.
// Real Chromium (headless_shell-1148), local :3000. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/l66coord/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 66, lane: "A-buyer", errors: [], preview: {}, f1reverify: {}, flow: {}, sweep: [] };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function ctxWith(w = 1280, lang = "en", token = null) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: token, l: lang });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  return { ctx, page };
}
const has = (t, s) => (t || "").includes(s);

// ---------- (1) Home "See preview" ----------
{
  const { ctx, page } = await ctxWith();
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const btns = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".product-card .preview-btn")];
    return { count: all.length, sample: all.slice(0, 2).map((b) => ({ txt: b.innerText.trim(), dataProduct: b.dataset.product, dataDo: b.dataset.do || null, visible: b.offsetParent !== null, rect: (() => { const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) }; })() })) };
  });
  // real click on first preview button (hover card first so .card-hover shows)
  const before = await page.evaluate(() => location.href);
  let realClick = {};
  try {
    const btn = page.locator(".product-card .preview-btn").first();
    await btn.hover().catch(() => {});
    await sleep(400);
    await btn.click({ timeout: 5000, force: false });
    await sleep(2000);
    realClick = await page.evaluate(() => ({ url: location.href, dialogOpen: !!document.querySelector("dialog[open]"), dialogTitle: document.querySelector("dialog[open] h2")?.innerText?.slice(0, 80) ?? null, quickView: !!document.querySelector("[data-quick-view], .quick-view, #quick-view") }));
  } catch (e) { realClick = { error: String(e).slice(0, 200) }; }
  // dispatched click on second button (fresh load)
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const disp = await page.evaluate(() => {
    const b = document.querySelectorAll(".product-card .preview-btn")[1];
    if (!b) return { found: false };
    const before = location.href;
    b.click();
    return { found: true, before, afterSync: location.href };
  });
  await sleep(2000);
  const dispAfter = await page.evaluate(() => ({ url: location.href, dialogOpen: !!document.querySelector("dialog[open]") }));
  // suite catalogue see-preview for comparison
  const { ctx: ctx2, page: p2 } = await ctxWith();
  await p2.goto(B + "/commerce.html?view=search&q=sneakers", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const suitePrev = await p2.evaluate(() => {
    const b = document.querySelector('.preview-btn[data-do="see-preview"]');
    return { count: document.querySelectorAll('.preview-btn[data-do="see-preview"]').length, found: !!b };
  });
  let suiteClick = {};
  if (suitePrev.found) {
    try {
      await p2.locator('.preview-btn[data-do="see-preview"]').first().click({ timeout: 5000, force: true });
      await sleep(2000);
      suiteClick = await p2.evaluate(() => ({ url: location.href, dialogOpen: !!document.querySelector("dialog[open]"), dialogTitle: document.querySelector("dialog[open] h2")?.innerText?.slice(0, 80) ?? null, bodyHasQuick: (document.querySelector("dialog[open]")?.innerText ?? "").slice(0, 120) }));
    } catch (e) { suiteClick = { error: String(e).slice(0, 200) }; }
  }
  out.preview = { homeBtns: btns, beforeUrl: before, realClick, dispatched: { ...disp, afterWait: dispAfter }, suite: { ...suitePrev, click: suiteClick } };
  await ctx.close(); await ctx2.close();
}

// ---------- (2) Loop 25 F1 re-verify ----------
// BN leftover checks (same expected strings as l25fix1-verify)
{
  const { ctx, page } = await ctxWith(1280, "bn");
  const check = async (name, url, enGone, bnPresent, extra) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    if (extra) await extra(page);
    const text = await page.evaluate(() => document.querySelector("#suite-main, #market-main, main")?.innerText ?? document.body.innerText);
    const gone = enGone.filter((s) => has(text, s));
    const missing = bnPresent.filter((s) => !has(text, s));
    out.f1reverify[name] = { leftoverEnglish: gone, bengaliMissing: missing, bengaliFound: bnPresent.filter((s) => has(text, s)) };
  };
  await check("affiliate", B + "/commerce.html?view=affiliate", ["Affiliate programme", "Promote, earn and grow", "Invite-only pilot", "Commission rates are set per campaign"], ["অ্যাফিলিয়েট", "আমন্ত্রণ"]);
  await check("ipr", B + "/commerce.html?view=ipr", ["Report IPR infringement", "How reporting works", "Submit a notice", "Account Registration"], ["আইপিআর", "রিপোর্ট"]);
  await check("transparency", B + "/commerce.html?view=transparency", ["Transparency Center", "Policies", "Enforcement"], ["স্বচ্ছতা"]);
  await check("wholesale", B + "/commerce.html?view=wholesale", ["Verify identity to access benefits", "Up to 55% off", "Based on products you viewed", "Top stores by items sold"], ["সেবা", "সোর্সিং"]);
  await check("categories", B + "/commerce.html?view=categories", ["Explore departments", "Big Sale", "Find a category"], ["বিভাগ"]);
  // PDP BN + quick view BN
  const res = await fetch(B + "/api/v1/products?per_page=1"); const d = await res.json(); const pid = d.items?.[0]?.id;
  await check("pdp", B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, ["Service commitment", "Return & refund policy"], ["সেবার অঙ্গীকার", "ফেরত"]);
  // quick view from suite search BN
  await page.goto(B + "/commerce.html?view=search&q=sneakers", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const qvBtn = await page.$('.preview-btn[data-do="see-preview"]');
  if (qvBtn) {
    await qvBtn.click({ force: true }); await sleep(2000);
    const qt = await page.evaluate(() => document.querySelector("dialog[open]")?.innerText ?? "");
    const enGone = ["Service commitment", "Add to cart", "Sold By", "Quantity"];
    out.f1reverify.quickView = { leftoverEnglish: enGone.filter((s) => has(qt, s)), bengaliFound: ["সেবার অঙ্গীকার", "কার্টে যোগ করুন", "বিক্রেতা", "পরিমাণ"].filter((s) => has(qt, s)) };
  } else out.f1reverify.quickView = { found: false };
  // singular "1 Reviews" EN + BN
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "en"); } catch (e) {} });
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const enText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  out.f1reverify.singularEn = { has1Reviews: has(enText, "1 Reviews"), has1Review: has(enText, "1 Review") };
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "bn"); } catch (e) {} });
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  const bnText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  out.f1reverify.singularBn = { has1Reviews: has(bnText, "1 Reviews"), hasSingular: has(bnText, "১টি রিভিউ") };
  // 44px controls @1280 EN
  await page.evaluate(() => { try { localStorage.setItem("nook-market-store-language", "en"); } catch (e) {} });
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.f1reverify.controls1280 = await page.evaluate(() => {
    const m = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; };
    return {
      variantBtn: m(".variant"), qtyBtn: m(".qty-btn"), qtyInput: m(".qty-stepper input"), couponStrip: m(".coupon-strip"),
      toggle: m(".choice-toggle button"), sizeGuide: m(".size-guide-link"),
    };
  });
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.f1reverify.controlsHome1280 = await page.evaluate(() => {
    const m = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width) }; };
    return { heroDot: m(".hero-dot"), dirSearch: m(".categories-search input, input[placeholder*='categor' i]") };
  });
  await ctx.close();
}

// ---------- (3) Fresh buyer flow (API register -> UI cart/checkout/cancel -> delete) ----------
{
  const email = `l66a-buyer-${Date.now()}@nook.test`;
  const reg = await api("POST", "/auth/register", null, { email, password: "L66a-Buyer-2026!", name: "L66A Buyer" });
  const tok = reg.j.data?.token;
  out.flow.register = { status: reg.status, hasToken: !!tok };
  if (tok) {
    const { ctx, page } = await ctxWith(1280, "en", tok);
    const res = await fetch(B + "/api/v1/products?per_page=1"); const d = await res.json(); const pid = d.items?.[0]?.id;
    await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const added = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button")].find((x) => /add to cart/i.test(x.innerText || "")); if (b) { b.click(); return true; } return false; });
    await sleep(2500);
    await page.goto(B + "/commerce.html?view=cart", { waitUntil: "domcontentloaded" });
    await sleep(3500);
    const cartText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText?.slice(0, 200) ?? "");
    // checkout via UI if possible, else API
    let orderNo = null;
    const co = await page.evaluate(() => { const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /checkout|place order/i.test(x.innerText || "")); if (b) { b.click(); return b.innerText.trim(); } return null; });
    await sleep(3000);
    const coText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText?.slice(0, 300) ?? "");
    out.flow.cart = { added, cartText, checkoutBtn: co, checkoutText: coText };
    // place order via API (UI checkout form fill is fragile; API proves the flow end-to-end)
    // L66 probe fix: proven address shape (recipient/address_line/country/state) + POST /checkout + cancel by UUID.
    const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L66A Buyer", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
    const addrId = addr.j.data?.id ?? addr.j.id;
    const cart = await api("GET", "/cart", tok);
    if (addrId) {
      const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod" });
      orderNo = place.j.data?.orders?.[0]?.order_number ?? place.j.data?.order_number ?? null;
      const orderId = place.j.data?.orders?.[0]?.id ?? null;
      out.flow.placeOrder = { status: place.status, orderNo, orderId, body: JSON.stringify(place.j).slice(0, 200) };
      if (orderId) {
        const cancel = await api("POST", `/orders/${orderId}/cancel`, tok, {});
        out.flow.cancel = { status: cancel.status, body: JSON.stringify(cancel.j).slice(0, 160) };
      }
    } else out.flow.placeOrder = { addrStatus: addr.status, body: JSON.stringify(addr.j).slice(0, 200) };
    const del = await api("DELETE", "/auth/account", tok, { password: "L66a-Buyer-2026!" });
    const relogin = await api("POST", "/auth/login", null, { email, password: "L66a-Buyer-2026!" });
    out.flow.cleanup = { deleteStatus: del.status, reloginStatus: relogin.status };
    await ctx.close();
  }
}

// ---------- (4) Sweep: 8 views x EN/BN x 1280/390 ----------
{
  const views = [
    ["home", B + "/"], ["deals", B + "/?department=deals#catalogue"], ["search", B + "/?q=sneakers"],
    ["account", B + "/commerce.html?view=account"], ["cart", B + "/commerce.html?view=cart"],
    ["help", B + "/commerce.html?view=help"], ["store", B + "/commerce.html?view=store&id=demo-store"],
    ["wholesale", B + "/commerce.html?view=wholesale"],
  ];
  for (const [name, url] of views) {
    for (const lang of ["en", "bn"]) {
      for (const w of [1280, 390]) {
        const { ctx, page } = await ctxWith(w, lang);
        const errs = [];
        page.on("pageerror", (e) => errs.push(String(e).slice(0, 120)));
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
          await sleep(3500);
          const info = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, cards: document.querySelectorAll(".product-card").length, mainLen: (document.querySelector("#suite-main, #market-main")?.innerText ?? "").length }));
          out.sweep.push({ name, lang, w, ...info, pageErrors: errs });
        } catch (e) { out.sweep.push({ name, lang, w, error: String(e).slice(0, 160) }); }
        await ctx.close();
      }
    }
  }
}
// ---------- (5) L66 touch re-verify + cold-load watch ----------
{
  const tctx = await browser.newContext({ viewport: { width: 390, height: 845 }, hasTouch: true, isMobile: true });
  await tctx.addInitScript(() => { try { localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} });
  const tpage = await tctx.newPage();
  tpage.on("pageerror", (e) => out.errors.push("touch pageerror: " + String(e).slice(0, 160)));
  await tpage.goto(B + "/", { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const before = await tpage.evaluate(() => {
    const b = document.querySelector(".product-card .preview-btn");
    if (!b) return { found: false };
    const cs = getComputedStyle(b);
    const card = b.closest(".product-card");
    const hover = card?.querySelector(".card-hover");
    const hcs = hover ? getComputedStyle(hover) : null;
    return { found: true, hoverNone: matchMedia("(hover: none)").matches, btnOpacity: cs.opacity, btnPointerEvents: cs.pointerEvents, hoverOpacity: hcs?.opacity, hoverPointerEvents: hcs?.pointerEvents };
  });
  let tap = {};
  try {
    const card = tpage.locator(".product-card").first();
    await card.scrollIntoViewIfNeeded().catch(() => {});
    await sleep(600);
    await tpage.locator(".product-card .preview-btn").first().tap({ timeout: 8000 });
    await sleep(2000);
    tap = await tpage.evaluate(() => ({ url: location.href, panelOpen: !!(document.querySelector("dialog[open]") || document.querySelector(".quick-view-panel, [data-quick-view]")?.offsetParent), bodyHasQuick: /Quick view/i.test(document.body.innerText) }));
  } catch (e) { tap = { error: String(e).slice(0, 200) }; }
  out.touch = { ...before, tap };
  await tctx.close();
  // cold-load watch: deals EN @1280 cards at 1.5s vs 3.5s
  const { ctx, page } = await ctxWith(1280, "en");
  await page.goto(B + "/?department=deals#catalogue", { waitUntil: "domcontentloaded" });
  await sleep(1500);
  const c15 = await page.evaluate(() => document.querySelectorAll(".product-card").length);
  await sleep(2000);
  const c35 = await page.evaluate(() => document.querySelectorAll(".product-card").length);
  out.coldLoad = { dealsEn1280cardsAt15s: c15, dealsEn1280cardsAt35s: c35 };
  await ctx.close();
}
await browser.close();
fs.writeFileSync(OUT + "l66a-audit.json", JSON.stringify(out, null, 2));
const fails = out.sweep.filter((r) => r.overflow || (r.pageErrors && r.pageErrors.length));
console.log("L66-A done. preview:", JSON.stringify(out.preview).slice(0, 600));
console.log("F1 reverify:", JSON.stringify(out.f1reverify).slice(0, 900));
console.log("flow:", JSON.stringify(out.flow).slice(0, 600));
console.log(`sweep ${out.sweep.length} loads, ${fails.length} with overflow/errors; pageerrors total: ${out.errors.length}`);
