// L5-A part 2: resume after part-1 screenshot crash (shared wishlist shot).
// Covers: orders list (correct view=orders), shared-wishlist re-shot,
// buyer B inline checkout, rapid cap, BF modal, home text + bargain rail,
// search 390, image fallback, coupon wallet + storefront collect, notifications,
// live URL. AUDIT ONLY.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const stamp = Date.now().toString(36);
const log = [];
const errs = [];
const step = (name, ok, detail = "") => { log.push({ step: name, ok, detail: String(detail).slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${String(detail).slice(0, 200)}`); };
async function api(path, { method = "GET", body, token } = {}) {
  const r = await fetch(`${API}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function login(email, pw) {
  const r = await api("/api/v1/auth/login", { method: "POST", body: { email, password: pw } });
  if (r.status !== 200) throw new Error(`login ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
async function register(email, pw, name) {
  const r = await api("/api/v1/auth/register", { method: "POST", body: { email, password: pw, name } });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
const shot = async (page, path) => { try { await page.screenshot({ path }); return true; } catch (e) { await page.waitForTimeout(1500); try { await page.screenshot({ path }); return true; } catch { errs.push("screenshot failed: " + path); return false; } } };
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (tok, opts = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...opts });
  if (tok) await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  return ctx;
};
const tokA = await login("l5a-a-mx2h8p9l@nook.demo", "L5aBuyer-2026!");
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e";
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609";
const SHARE = "http://127.0.0.1:3000/commerce.html?view=wishlist&user=43bafdcb-1622-43ea-a34c-9ad083126402";

// ---------- Orders list (correct view) ----------
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("orders-list: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=orders`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const t = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("orders list (view=orders) shows both new orders", t.includes("NK-20261129-0041") && t.includes("NK-20261129-0042"), t.slice(0, 300).replace(/\n/g, " | "));
  await shot(page, `${OUT}/l5a-orders-list-1280.png`);
  await ctx.close();
}
// ---------- Shared wishlist re-shot (logged out) ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("shared2: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(SHARE, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const body = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH shared wishlist re-check: both items, read-only", body.includes("Running Shoes") && body.includes("Strawberry") && /Read-only/i.test(body), body.slice(0, 200).replace(/\n/g, " | "));
  await shot(page, `${OUT}/l5a-shared-loggedout.png`);
  await ctx.close();
}
// ---------- Buyer B: inline checkout ----------
const buyerBEmail = `l5a-b2-${stamp}@nook.demo`;
const tokB = await register(buyerBEmail, "L5aBuyer-2026!", "L5B Buyer");
{
  const r = await api("/api/v1/cart", { method: "POST", body: { product_id: MUG, qty: 1 }, token: tokB });
  step("buyer B cart add (mug)", r.status === 200 || r.status === 201, `status=${r.status}`);
  const ctx = await newCtx(tokB);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("inline-checkout: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-form="checkout"] [name="recipient"]', { timeout: 25000 });
  await page.waitForTimeout(3000);
  const hasSavedSelect = await page.evaluate(() => !!document.querySelector("#checkout-address"));
  step("R2 inline checkout: no saved-address select for fresh buyer", !hasSavedSelect, `hasSavedSelect=${hasSavedSelect}`);
  await page.fill('[data-form="checkout"] [name="recipient"]', "L5B Buyer");
  await page.fill('[data-form="checkout"] [name="phone"]', "01712345678");
  await page.fill('[data-form="checkout"] [name="address"]', "12 Test Road, Dhanmondi");
  await page.selectOption('[data-form="checkout"] [name="state"]', "Dhaka");
  await page.selectOption('[data-form="checkout"] [name="city"]', "Dhaka");
  await page.fill('[data-form="checkout"] [name="zip"]', "1205");
  await page.click('[data-form="checkout"] button.solid');
  await page.waitForTimeout(6000);
  const after = await page.evaluate(() => ({ url: location.href, h1: document.querySelector("h1")?.textContent?.trim() ?? null }));
  const orderNoB = new URL(after.url).searchParams.get("placed");
  step("R2 inline address order places (confirmation)", after.h1 === "Order confirmed" && !!orderNoB, `${after.h1} placed=${orderNoB}`);
  await shot(page, `${OUT}/l5a-inline-checkout-confirm.png`);
  await ctx.close();
}
// ---------- Rapid cart + cap ----------
{
  const ctx2 = await newCtx(tokB);
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => errs.push("rapid-cart: " + String(e).split("\n")[0].slice(0, 160)));
  await api("/api/v1/cart", { method: "POST", body: { product_id: WALLET, qty: 1 }, token: tokB });
  await page2.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await page2.waitForTimeout(4000);
  const incBtn = await page2.$(`[data-do="cart-inc"]`);
  step("R3 cart + button present", !!incBtn);
  if (incBtn) {
    for (let i = 0; i < 8; i++) { await page2.click(`[data-do="cart-inc"]`).catch(() => {}); }
    await page2.waitForTimeout(4000);
    const cartTxt = await page2.evaluate(() => document.querySelector("main")?.innerText ?? "");
    const apiCart = await api("/api/v1/cart", { token: tokB });
    const items = apiCart.json?.items ?? apiCart.json?.data?.items ?? apiCart.json?.data ?? [];
    const line = (Array.isArray(items) ? items : []).find((l) => l.product_id === WALLET);
    const qty = line?.qty ?? line?.quantity;
    step("R3 8 rapid + clicks reach the cap (qty 3 = stock)", qty === 3, `api qty=${qty} stock=3 line=${JSON.stringify(line)}`);
    step("R3 cap notice shows", /Only 3 in stock|most available|only .* in stock/i.test(cartTxt), cartTxt.slice(0, 500).replace(/\n/g, " | "));
    await shot(page2, `${OUT}/l5a-cart-cap-1280.png`);
  }
  await ctx2.close();
}
// ---------- BF modal at most once ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("bf-modal: " + String(e).split("\n")[0].slice(0, 160)));
  let appearances = 0; const notes = [];
  for (let load = 1; load <= 3; load++) {
    await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const modal = await page.evaluate(() => {
      const dlg = document.querySelector('#suite-dialog, [role="dialog"], .modal');
      return { hasDialog: !!dlg, dialogText: dlg ? dlg.innerText.slice(0, 200) : "" };
    });
    const shown = modal.hasDialog && /Black Friday|Big Sale|Sale/i.test(modal.dialogText);
    if (shown) appearances++;
    notes.push(`load${load}: dialog=${modal.hasDialog} shown=${shown} ${modal.dialogText.slice(0, 80).replace(/\n/g, " | ")}`);
    if (shown) { const c = await page.$(`#suite-dialog button, [role="dialog"] button`); if (c) { await c.click(); await page.waitForTimeout(800); } }
  }
  step("R4 BF modal appears at most once across 3 fresh loads", appearances <= 1, `appearances=${appearances} | ${notes.join(" || ")}`);
  await ctx.close();
}
// ---------- Home text + bargain rail ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("home: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const homeTxt = await page.evaluate(() => document.body.innerText);
  const bad = ["Dec 4", "Sale Ends", "Black Friday"].filter((s) => homeTxt.includes(s));
  step("R7 no Dec 4 / Sale Ends / Black Friday text on home", bad.length === 0, bad.length ? `found: ${bad.join(", ")}` : "clean");
  const rail = await page.evaluate(() => {
    const el = document.querySelector("#bargain-rail");
    if (!el) return null;
    return { heading: el.innerText.slice(0, 200), cards: [...el.querySelectorAll(".rail-card")].map((c) => ({ name: c.querySelector("h3")?.innerText ?? "", priceText: c.querySelector(".rail-price .money")?.innerText ?? c.innerText.match(/৳[\d,]+/)?.[0] ?? "", href: c.querySelector("a")?.getAttribute("href") ?? "" })) };
  });
  step("FRESH Under-৳500 rail present on home", !!rail && rail.cards.length > 0, rail ? `${rail.cards.length} cards` : "no #bargain-rail");
  const badPrices = (rail?.cards ?? []).filter((c) => { const n = Number((c.priceText.replace(/[^0-9.]/g, "") || "0")); return !(n > 0 && n < 500); });
  step("FRESH every bargain price < ৳500", !!rail && badPrices.length === 0, rail ? `prices: ${rail.cards.map((c) => c.priceText).join(", ")}` : "");
  step("FRESH rail heading says Under ৳500", !!rail && rail.heading.includes("Under ৳500"), (rail?.heading ?? "").split("\n").slice(0, 3).join(" | "));
  await shot(page, `${OUT}/l5a-home-1280.png`);
  if (rail?.cards?.length) {
    const [popup] = await Promise.all([ctx.waitForEvent("page").catch(() => null), page.click("#bargain-rail .rail-card a").catch(() => {})]);
    if (popup) { await popup.waitForTimeout(4000); step("FRESH bargain card click opens PDP", popup.url().includes("view=product"), popup.url()); await shot(popup, `${OUT}/l5a-bargain-pdp.png`); }
    else step("FRESH bargain card click opens PDP", page.url().includes("view=product"), page.url());
  }
  await ctx.close();
}
// ---------- Search 390px ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("search390: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=search&q=headphones`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth - window.innerWidth }));
  step("R5 search page at 390px has no horizontal overflow", ov.overflow === 0, `scrollWidth=${ov.sw} innerWidth=${ov.iw} overflow=${ov.overflow}px`);
  await shot(page, `${OUT}/l5a-search-390.png`);
  await ctx.close();
}
// ---------- Dead image fallback ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("img: " + String(e).slice(0, 150)));
  await page.goto(`${B}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(".rich-card img", { timeout: 25000 });
  await page.waitForTimeout(1500);
  const goodSrc = await page.evaluate(() => { const good = [...document.querySelectorAll(".rich-card img")].find((i) => i.complete && i.naturalWidth > 0); return good?.getAttribute("src") ?? null; });
  await ctx.close();
  const abs = goodSrc ? new URL(goodSrc, B).href : null;
  if (abs) {
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page2 = await ctx2.newPage();
    await page2.route(abs, (route) => route.abort("failed"));
    await page2.goto(`${B}/commerce.html?view=search&q=sneakers`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page2.waitForSelector(".rich-card", { timeout: 25000 });
    await page2.waitForTimeout(3000);
    const res = await page2.evaluate((src) => ({ cards: document.querySelectorAll(".rich-card").length, fallbackCount: document.querySelectorAll(".rich-card .product-no-image").length, fallbackTexts: [...document.querySelectorAll(".rich-card .product-no-image")].slice(0, 3).map((el) => el.textContent.trim()), deadImgLeft: [...document.querySelectorAll(".rich-card img")].some((i) => i.getAttribute("src") === src) }), goodSrc);
    step("R6 dead product image shows Image unavailable fallback", res.fallbackCount >= 1 && res.fallbackTexts[0] === "Image unavailable" && !res.deadImgLeft, JSON.stringify(res));
    await shot(page2, `${OUT}/l5a-img-fallback-1280.png`);
    await ctx2.close();
  } else step("R6 dead product image shows Image unavailable fallback", false, "no good img found to abort");
}
// ---------- Coupon wallet + storefront collect + notifications ----------
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("coupons: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=coupons`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const cTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH coupon wallet tab renders (mentions NOOKBF500 or coupons)", /NOOKBF500|Coupon/i.test(cTxt), cTxt.slice(0, 300).replace(/\n/g, " | "));
  await shot(page, `${OUT}/l5a-coupon-wallet.png`);
  await page.goto(`${B}/commerce.html?view=store&slug=demo-store`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4500);
  const sTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  const collectBtn = await page.$(`button:has-text("Collect"), [data-do*="coupon"], [data-do*="collect"]`);
  step("FRESH storefront renders Demo Store", /Demo Store/.test(sTxt), sTxt.slice(0, 150).replace(/\n/g, " | "));
  step("FRESH storefront shows a coupon Collect action", !!collectBtn, collectBtn ? "found" : sTxt.slice(0, 400).replace(/\n/g, " | "));
  if (collectBtn) {
    await collectBtn.click(); await page.waitForTimeout(2500);
    const afterTxt = await page.evaluate(() => document.body.innerText);
    step("FRESH storefront coupon Collect responds (collected/claimed/owned)", /Collected|Claimed|already|in your wallet|Coupon collected/i.test(afterTxt), afterTxt.slice(0, 300).replace(/\n/g, " | "));
    await shot(page, `${OUT}/l5a-storefront-coupon.png`);
  }
  await page.goto(`${B}/commerce.html?view=account&tab=notifications`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const nTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH account Notifications tab renders with real entries", /Notification/i.test(nTxt) && /(Order|Delivered|Coupon|Review|shipped|confirmed)/i.test(nTxt), nTxt.slice(0, 400).replace(/\n/g, " | "));
  await shot(page, `${OUT}/l5a-notifications.png`);
  await ctx.close();
  const wallet = await api("/api/v1/coupons/wallet", { token: tokA });
  step("FRESH coupon wallet API readable", wallet.status === 200, `status=${wallet.status} ${wallet.text.slice(0, 200)}`);
}
const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/l5a-verify2.json`, JSON.stringify({ steps: log, pageErrors: errs, buyerB: buyerBEmail }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} steps passed; page errors: ${errs.length}`);
if (errs.length) console.log("PAGE ERRORS:", errs.join(" || "));
await browser.close();
process.exit(failed.length ? 1 : 0);
