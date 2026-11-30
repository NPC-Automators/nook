// L5-A audit (Loop 5, buyer slice): regression-check Loop 4 buyer fixes +
// fresh buyer sweep. AUDIT ONLY — no fixes. Real Chromium, local :3000/:3001.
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
async function register(email, pw, name) {
  const r = await api("/api/v1/auth/register", { method: "POST", body: { email, password: pw, name } });
  if (r.status !== 201 && r.status !== 200) throw new Error(`register ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
async function login(email, pw) {
  const r = await api("/api/v1/auth/login", { method: "POST", body: { email, password: pw } });
  if (r.status !== 200) throw new Error(`login ${r.status} ${r.text.slice(0, 150)}`);
  return r.json.data.token;
}
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const newCtx = async (tok, opts = {}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...opts });
  if (tok) await ctx.addInitScript((t) => { localStorage.setItem("nook-token", t); }, tok);
  return ctx;
};

// ---------- Setup buyer A: 2-store cart, NOOKBF500 ----------
const SHOES = "7f5596e8-489b-46fc-83cf-996976808542"; // Loop2 Running Shoes 2500, loop2-demo-store
const EARRINGS = await (async () => {
  const r = await api("/api/v1/products?store=demo-store&per_page=100&in_stock=true");
  return (r.json.items ?? []).find((p) => p.name.startsWith("Red Strawberry Stud Earrings"));
})();
const WALLET = "651a2d87-b7fc-4ba9-b8a1-149918c9f05e"; // stock 3
const MUG = "5fc492bb-982e-45b5-bd21-2cda89b61609"; // Loop2 mug 450
const buyerAEmail = `l5a-a-${stamp}@nook.demo`;
const tokA = await register(buyerAEmail, "L5aBuyer-2026!", "L5A Buyer");
const meA = await api("/api/v1/auth/me", { token: tokA });
const buyerAId = meA.json?.data?.id;
step("buyer A registered (real API)", !!buyerAId, `id=${buyerAId} email=${buyerAEmail}`);
const addrA = await api("/api/v1/addresses", { method: "POST", body: { label: "Home", recipient: "L5A Buyer", phone: "01712345678", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205", is_default: true }, token: tokA });
const addrAId = addrA.json?.data?.id;
step("buyer A address created", addrA.status === 201, `status=${addrA.status} id=${addrAId}`);
for (const p of [SHOES, EARRINGS.id]) {
  const r = await api("/api/v1/cart", { method: "POST", body: { product_id: p, qty: 1 }, token: tokA });
  step(`cart add ${p.slice(0, 8)}`, r.status === 200 || r.status === 201, `status=${r.status}`);
}
const prev = await api("/api/v1/checkout/preview", { method: "POST", body: { address_id: addrAId, city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], use_coins: false }, token: tokA });
step("R1 preview: NOOKBF500 auto-eligible, placeable, -500", prev.json?.data?.placeable === true && prev.json?.data?.discount_total === 500, `status=${prev.status} placeable=${prev.json?.data?.placeable} discount=${prev.json?.data?.discount_total} subtotal=${prev.json?.data?.subtotal}`);
const co = await api("/api/v1/checkout", { method: "POST", body: { address_id: addrAId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" }, token: tokA });
const ordersA = co.json?.data?.orders ?? [];
step("R1 multi-store checkout with NOOKBF500 succeeds", co.status === 200 && ordersA.length === 2, `status=${co.status} orders=${ordersA.map((o) => `${o.order_number} store=${o.store_id} disc=${o.discount_total}`).join(" | ")}`);
const discSum = ordersA.reduce((s, o) => s + (o.discount_total ?? 0), 0);
step("R1 discount split sums to 500 across 2 orders", discSum === 500, `sum=${discSum} parts=${ordersA.map((o) => o.discount_total).join("+")}`);
const orderIds = ordersA.map((o) => o.id);
const orderNums = ordersA.map((o) => o.order_number);

// ---------- Invoice per order (API + browser) ----------
const invApi = [];
for (const o of ordersA) {
  const r = await api(`/api/v1/orders/${o.id}/invoice`, { token: tokA });
  const txt = JSON.stringify(r.json ?? {});
  invApi.push({ order: o.order_number, status: r.status, hasCouponLine: /NOOKBF500/.test(txt), discount_total: o.discount_total, snippet: txt.slice(0, 300) });
}
step("FRESH invoice API: 1st order shows NOOKBF500 line", invApi[0]?.hasCouponLine === true, JSON.stringify(invApi[0]));
step("FRESH invoice API: 2nd+ order coupon line present?", invApi[1]?.hasCouponLine === true, `order=${invApi[1]?.order} hasCoupon=${invApi[1]?.hasCouponLine} discount_total=${invApi[1]?.discount_total} (Loop 4 known gap: expect false)`);
fs.writeFileSync(`${OUT}/l5a-invoices.json`, JSON.stringify(invApi, null, 2));

// ---------- Browser: orders list + order detail + invoice popup (2nd order) ----------
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("orders: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=orders`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const ordersTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("orders tab lists both new orders", orderNums.every((n) => ordersTxt.includes(n)), orderNums.join(", "));
  await page.screenshot({ path: `${OUT}/l5a-orders-1280.png` });
  // Open 2nd order detail (the one whose invoice may lack the coupon line).
  const second = ordersA[1];
  await page.goto(`${B}/commerce.html?view=order&id=${second.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const detTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("order detail renders 2nd order (discount shown)", detTxt.includes(second.order_number) && /Discount/.test(detTxt), detTxt.slice(0, 250).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-order-detail-1280.png` });
  const popupPromise = ctx.waitForEvent("page", { timeout: 6000 }).catch(() => null);
  const invBtn = await page.$(`[data-do='invoice-download'], button:has-text('Invoice')`);
  step("Invoice button present on order detail", !!invBtn);
  if (invBtn) {
    await invBtn.click();
    const popup = await popupPromise;
    const target = popup || page;
    await target.waitForTimeout(2500);
    const invTxt = await target.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    step("FRESH browser invoice (2nd order) shows NOOKBF500 line?", /NOOKBF500/.test(invTxt), invTxt.slice(0, 400));
    await target.screenshot({ path: `${OUT}/l5a-invoice-2nd-1280.png` });
    if (popup) await popup.close();
  }
  await ctx.close();
}

// ---------- Deliver demo-store order, then review in browser (+5 coins) ----------
const demoOrder = ordersA.find((o) => o.store_id === "demo-store");
const loop2Order = ordersA.find((o) => o.store_id !== "demo-store");
let delivered = false;
{
  const sellerTok = await login("demo-seller@nook.demo", "Demo-Seller-2026!");
  for (const st of ["confirmed", "shipped", "delivered"]) {
    const r = await api(`/api/v1/seller/orders/${demoOrder.id}/status`, { method: "PATCH", body: { status: st }, token: sellerTok });
    delivered = delivered || r.status === 200;
    step(`seller marks demo order ${st}`, r.status === 200, `status=${r.status} ${r.text.slice(0, 100)}`);
  }
}
const coinsBefore = await api("/api/v1/coins", { token: tokA });
const ledgerBefore = (await api("/api/v1/coins/ledger?limit=100&page=1", { token: tokA })).json?.items ?? [];
const reviewGrantsBefore = ledgerBefore.filter((e) => e.reason === "review").length;
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("review: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=product&id=${EARRINGS.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const tabBtn = await page.$(`[data-do="product-tab"][data-value="reviews"]`);
  step("FRESH Reviews tab button present on PDP", !!tabBtn);
  if (tabBtn) { await tabBtn.click(); await page.waitForTimeout(5000); }
  const writeBtn = await page.$(`[data-do="review"]`);
  step("FRESH Write a review enabled (delivered order)", !!writeBtn);
  if (writeBtn) {
    await writeBtn.click(); await page.waitForTimeout(1200);
    await page.fill('#suite-dialog form[data-form="review"] textarea[name="copy"]', "L5A test review — arrived as described, good value.");
    await page.fill('#suite-dialog form[data-form="review"] input[name="title"]', "L5A review");
    await page.click('#suite-dialog form[data-form="review"] button.solid');
    await page.waitForTimeout(3000);
    const toast = await page.evaluate(() => document.body.innerText);
    step("FRESH review submit toast mentions +5 coins", toast.includes("+5 coins"), toast.slice(0, 300).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/l5a-review-toast.png` });
  }
  await ctx.close();
}
const ledgerAfter = (await api("/api/v1/coins/ledger?limit=100&page=1", { token: tokA })).json?.items ?? [];
const reviewGrantsAfter = ledgerAfter.filter((e) => e.reason === "review");
step("FRESH coins ledger: exactly 1 new review grant (+5)", reviewGrantsAfter.length === reviewGrantsBefore + 1 && reviewGrantsAfter[reviewGrantsAfter.length - 1]?.delta === 5, `before=${reviewGrantsBefore} after=${reviewGrantsAfter.length} deltas=${reviewGrantsAfter.map((e) => e.delta)}`);
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("coins-tab: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=coins`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const t = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH Coins tab states review rule (+5, once per review)", /Review — \+5 coins when you post a review \(once per review/.test(t), "");
  step("FRESH Coins tab shows Review bonus entry", (t.match(/Review bonus/g) ?? []).length >= 1, `count=${(t.match(/Review bonus/g) ?? []).length}`);
  await page.screenshot({ path: `${OUT}/l5a-coins-tab.png` });
  await ctx.close();
}

// ---------- Wishlist share ----------
let shareLink = "";
{
  for (const p of [SHOES, EARRINGS.id]) {
    const r = await api("/api/v1/wishlist", { method: "POST", body: { product_id: p }, token: tokA });
    step(`wishlist add ${p.slice(0, 8)}`, r.status === 201 || r.status === 409, `status=${r.status}`);
  }
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("wishlist-owner: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=saved`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const btn = await page.$(`[data-do="share-wishlist"]`);
  step("FRESH Share wishlist button on Wishlist tab", !!btn);
  if (btn) {
    await btn.click(); await page.waitForTimeout(1200);
    try { shareLink = await page.evaluate(() => navigator.clipboard.readText()); } catch { shareLink = ""; }
    if (!shareLink) shareLink = await page.evaluate(() => document.querySelector('#suite-dialog input[aria-label="Wishlist URL"]')?.value ?? "");
    step("FRESH share link copied", !!shareLink && shareLink.includes("/commerce.html?view=wishlist&user="), shareLink);
    await page.screenshot({ path: `${OUT}/l5a-wishlist-tab.png` });
  }
  await ctx.close();
}
if (shareLink) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("shared-loggedout: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(shareLink, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const body = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH shared wishlist (logged out) shows both items", body.includes("Running Shoes") && body.includes("Strawberry"), body.slice(0, 250).replace(/\n/g, " | "));
  step("FRESH shared view has no Remove buttons", !/Remove/.test(body), "");
  step("FRESH shared view has no Add to cart buttons", !/Add to cart/.test(body), "");
  step("FRESH shared view exposes no owner email/name", !body.includes(buyerAEmail) && !body.includes("L5A Buyer"), "");
  step("FRESH shared view says read-only", /Read-only/i.test(body), "");
  await page.screenshot({ path: `${OUT}/l5a-shared-loggedout.png` });
  await ctx.close();
}

// ---------- Buyer B: inline checkout with NO saved address (browser) ----------
const buyerBEmail = `l5a-b-${stamp}@nook.demo`;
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
  await page.screenshot({ path: `${OUT}/l5a-inline-checkout-confirm.png` });
  await ctx.close();
  // --- Rapid cart + cap notice (buyer B, wallet stock 3) ---
  const ctx2 = await newCtx(tokB);
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => errs.push("rapid-cart: " + String(e).split("\n")[0].slice(0, 160)));
  await api("/api/v1/cart", { method: "POST", body: { product_id: WALLET, qty: 1 }, token: tokB });
  await page2.goto(`${B}/commerce.html?view=cart`, { waitUntil: "domcontentloaded" });
  await page2.waitForTimeout(4000);
  const incBtn = await page2.$(`[data-do="cart-inc"], button:has-text("+")`);
  step("R3 cart + button present", !!incBtn);
  if (incBtn) {
    for (let i = 0; i < 8; i++) { await page2.click(`[data-do="cart-inc"]`).catch(async () => { await page2.click(`button:has-text("+")`).catch(() => {}); }); }
    await page2.waitForTimeout(4000);
    const cartTxt = await page2.evaluate(() => document.querySelector("main")?.innerText ?? "");
    const qtyMatch = cartTxt.match(/Gold and Black Zip-Around Wallet[\s\S]{0,300}?(\d+)/);
    const apiCart = await api("/api/v1/cart", { token: tokB });
    const line = (apiCart.json?.items ?? apiCart.json?.data?.items ?? []).find((l) => l.product_id === WALLET);
    const qty = line?.qty ?? line?.quantity;
    step("R3 8 rapid + clicks reach the cap (qty 3 = stock)", qty === 3, `api qty=${qty} stock=3`);
    step("R3 cap notice shows", /Only 3 in stock|most available|only .* in stock/i.test(cartTxt), cartTxt.slice(0, 400).replace(/\n/g, " | "));
    await page2.screenshot({ path: `${OUT}/l5a-cart-cap-1280.png` });
  }
  await ctx2.close();
}

// ---------- BF modal at most once (fresh browser context) ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("bf-modal: " + String(e).split("\n")[0].slice(0, 160)));
  let appearances = 0;
  for (let load = 1; load <= 3; load++) {
    await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const modal = await page.evaluate(() => {
      const dlg = document.querySelector('#suite-dialog, [role="dialog"], .modal, .sale-modal');
      const txt = document.body.innerText;
      return { hasDialog: !!dlg, dialogText: dlg ? dlg.innerText.slice(0, 200) : "", bodyHasBF: /Black Friday/i.test(txt) };
    });
    const shown = modal.hasDialog && /Black Friday|Big Sale|Sale/i.test(modal.dialogText);
    if (shown) appearances++;
    console.log(`  BF load ${load}: dialog=${modal.hasDialog} shown=${shown} text=${modal.dialogText.slice(0, 80).replace(/\n/g, " | ")}`);
    if (shown) { const c = await page.$(`#suite-dialog button, [role="dialog"] button`); if (c) { await c.click(); await page.waitForTimeout(800); } }
  }
  step("R4 BF modal appears at most once across 3 fresh loads", appearances <= 1, `appearances=${appearances}`);
  await ctx.close();
}

// ---------- Home: no Dec 4 / Sale Ends / Black Friday text; bargain rail ----------
let bargainHref = null;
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
  await page.screenshot({ path: `${OUT}/l5a-home-1280.png` });
  if (rail?.cards?.length) {
    bargainHref = rail.cards[0].href;
    const [popup] = await Promise.all([ctx.waitForEvent("page").catch(() => null), page.click("#bargain-rail .rail-card a").catch(() => {})]);
    if (popup) { await popup.waitForTimeout(4000); step("FRESH bargain card click opens PDP", popup.url().includes("view=product"), popup.url()); await popup.screenshot({ path: `${OUT}/l5a-bargain-pdp.png` }); }
    else step("FRESH bargain card click opens PDP", page.url().includes("view=product"), page.url());
  }
  await ctx.close();
}

// ---------- Search 390px overflow ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("search390: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=search&q=headphones`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflow: document.documentElement.scrollWidth - window.innerWidth }));
  step("R5 search page at 390px has no horizontal overflow", ov.overflow === 0, `scrollWidth=${ov.sw} innerWidth=${ov.iw} overflow=${ov.overflow}px`);
  await page.screenshot({ path: `${OUT}/l5a-search-390.png` });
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
    await page2.screenshot({ path: `${OUT}/l5a-img-fallback-1280.png` });
    await ctx2.close();
  } else step("R6 dead product image shows Image unavailable fallback", false, "no good img found to abort (all images failing in VM?)");
}

// ---------- Coupon wallet + storefront coupon collect; notifications tab ----------
{
  const ctx = await newCtx(tokA);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("coupons: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=account&tab=coupons`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const cTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  step("FRESH coupon wallet tab renders (mentions NOOKBF500 or coupons)", /NOOKBF500|Coupon/i.test(cTxt), cTxt.slice(0, 300).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-coupon-wallet.png` });
  // Storefront: demo-store page, look for coupon Collect.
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
    await page.screenshot({ path: `${OUT}/l5a-storefront-coupon.png` });
  }
  // Notifications tab.
  await page.goto(`${B}/commerce.html?view=account&tab=notifications`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const nTxt = await page.evaluate(() => document.querySelector("main")?.innerText ?? "");
  const notifCount = (nTxt.match(/Order|Delivered|Coupon|Review|shipped|confirmed/gi) ?? []).length;
  step("FRESH account Notifications tab renders with real entries", /Notification/i.test(nTxt) && notifCount > 0, nTxt.slice(0, 400).replace(/\n/g, " | "));
  await page.screenshot({ path: `${OUT}/l5a-notifications.png` });
  await ctx.close();
  // Coupon wallet API cross-check: is NOOKBF500 already redeemed for buyer A (used at checkout)?
  const wallet = await api("/api/v1/coupons/wallet", { token: tokA });
  step("FRESH coupon wallet API readable", wallet.status === 200, `status=${wallet.status} ${wallet.text.slice(0, 200)}`);
}

// ---------- Live URL spot check (curl only) ----------
{
  const live = fs.readFileSync("/home/hatch/workspace/nook/.live-url", "utf8").trim();
  try {
    const r = await fetch(live, { signal: AbortSignal.timeout(15000) });
    step("live URL spot check (curl-equivalent fetch)", r.status === 200, `${live} -> ${r.status}`);
  } catch (e) { step("live URL spot check (curl-equivalent fetch)", false, `${live} -> ${String(e).slice(0, 120)}`); }
}

const failed = log.filter((l) => !l.ok);
fs.writeFileSync(`${OUT}/l5a-verify.json`, JSON.stringify({ steps: log, pageErrors: errs, buyerA: buyerAEmail, buyerAId, buyerB: buyerBEmail, orders: orderNums, shareLink, bargainHref }, null, 2));
console.log(`\n${log.length - failed.length}/${log.length} steps passed; page errors: ${errs.length}`);
if (errs.length) console.log("PAGE ERRORS:", errs.join(" || "));
await browser.close();
process.exit(failed.length ? 1 : 0);
