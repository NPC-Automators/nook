// U2 Loop 18 — AFTER verification: all 7 fixes, real Chromium 1280 + 390.
// Usage: node scan/render-diag/u2-verify.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/u2-verify.json";
const D = "/home/hatch/workspace/nook/scan/render-diag/";
const results = {};
const ok = (k, v) => { results[k] = v; console.log(`${v === true || (typeof v === "string" && v.startsWith("PASS")) ? "PASS" : "CHECK"} ${k}: ${JSON.stringify(v)}`); };

async function req(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}
const stamp = Date.now().toString(36);
const BUYER_PW = "U2-Verify-2026!";
const buyerEmail = `u2-vbuyer-${stamp}@nook.test`;
const buyer2Email = `u2-vbuyer2-${stamp}@nook.test`;

const sellerLogin = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
if (sellerLogin.status !== 200) throw new Error("seller login failed: " + sellerLogin.text);
const sellerTok = sellerLogin.json.data.token;
ok("seller-login", true);

// --- Setup: buyer + order (for dispute gate + confirm receipt) --------------
const reg = await req("POST", "/api/v1/auth/register", null, { email: buyerEmail, password: BUYER_PW, name: "U2 VBuyer" });
if (reg.status !== 201 && reg.status !== 200) throw new Error("buyer register failed: " + reg.text);
const buyerTok = reg.json.data.token;
ok("buyer-register", buyerEmail);
const addr = await req("POST", "/api/v1/addresses", buyerTok, { recipient: "U2 VBuyer", phone: "01700000002", address_line: "2 U2 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1200" });
const addressId = addr.json?.data?.id;
if (!addressId) throw new Error("address failed: " + addr.text);
const prods = await req("GET", "/api/v1/stores/demo-store/products?per_page=100", null);
const prod = (prods.json?.items ?? prods.json?.data?.items ?? prods.json?.data ?? []).find((p) => p.stock > 0 && p.price <= 1000);
if (!prod) throw new Error("no cheap demo-store product");
const cart = await req("POST", "/api/v1/cart", buyerTok, { product_id: prod.id, qty: 1 });
if (cart.status !== 200 && cart.status !== 201) throw new Error("cart failed: " + cart.text);
const co = await req("POST", "/api/v1/checkout", buyerTok, { address_id: addressId, phone: "01700000002", payment_method: "bkash" });
if (co.status !== 200 && co.status !== 201) throw new Error("checkout failed: " + co.text);
const order = co.json.data.orders.find((o) => o.store_name === "Demo Store") ?? co.json.data.orders[0];
ok("order-placed", `${order.order_number} total ৳${order.total}`);
const ship = await req("PATCH", `/api/v1/seller/orders/${order.id}/status`, sellerTok, { status: "shipped", courier: "U2Courier", tracking_number: "U2TRACK01" });
if (ship.status !== 200) throw new Error("ship failed: " + ship.text);
const deliv = await req("PATCH", `/api/v1/seller/orders/${order.id}/status`, sellerTok, { status: "delivered" });
if (deliv.status !== 200) throw new Error("deliver failed: " + deliv.text);
ok("order-delivered", true);
// Buyer opens a return dispute; seller counter-offers (pending).
const disp = await req("POST", "/api/v1/disputes", buyerTok, { order_id: order.id, type: "return", reason: "U2 verify: item arrived damaged, requesting return." });
if (disp.status !== 200 && disp.status !== 201) throw new Error("dispute create failed: " + disp.text);
const disputeId = disp.json?.data?.id ?? disp.json?.id;
ok("dispute-created", disputeId);
const coffer = await req("POST", `/api/v1/seller/disputes/${disputeId}/counter-offer`, sellerTok, { amount: 100 });
if (coffer.status !== 200 && coffer.status !== 201) throw new Error("counter-offer failed: " + coffer.text);
const dcheck = await req("GET", `/api/v1/seller/disputes?per_page=100`, sellerTok);
const drow = (dcheck.json?.data?.items ?? dcheck.json?.items ?? []).find((d) => d.id === disputeId);
ok("counter-offer-pending-api", drow?.counter_offer_status === "pending" ? "PASS" : `status=${drow?.counter_offer_status}`);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const RED = "rgb(240, 6, 51)";

// --- Fix 1: sidebar tap-through at 390px (ALL links) -------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const links = await page.$$eval(".seller-sidebar nav a", (as) => as.map((a) => ({ text: a.textContent.trim(), href: a.getAttribute("href") })));
  ok("sidebar-390-link-count", links.length);
  const tapResults = [];
  for (const l of links) {
    const href = l.href;
    const tab = new URL(href, WEB).searchParams.get("tab") ?? "overview";
    // elementFromPoint check right before tapping
    const hit = await page.evaluate((h) => {
      const a = [...document.querySelectorAll(".seller-sidebar nav a")].find((x) => x.getAttribute("href") === h);
      if (!a) return "missing";
      const r = a.getBoundingClientRect();
      a.scrollIntoView({ block: "center" });
      const r2 = a.getBoundingClientRect();
      const el = document.elementFromPoint(r2.x + r2.width / 2, r2.y + r2.height / 2);
      return el === a || a.contains(el) ? "self" : "BLOCKED by " + (el?.tagName ?? "?");
    }, href);
    // real tap
    await page.evaluate((h) => {
      const a = [...document.querySelectorAll(".seller-sidebar nav a")].find((x) => x.getAttribute("href") === h);
      a.scrollIntoView({ block: "center" });
      a.click();
    }, href);
    await page.waitForTimeout(1800);
    const url = page.url();
    const h1 = await page.evaluate(() => document.querySelector("#suite-main h1, #suite-main h2")?.textContent?.trim() ?? "");
    tapResults.push({ tab: l.text, hit, landed: url.includes(`tab=${tab}`) || (tab === "overview" && !url.includes("tab=")), h1: h1.slice(0, 40) });
  }
  const blocked = tapResults.filter((r) => r.hit !== "self" || !r.landed);
  ok("sidebar-390-tap-all", blocked.length === 0 ? `PASS ${tapResults.length}/${tapResults.length} tapped, all landed` : JSON.stringify(blocked.slice(0, 8)));
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  await page.screenshot({ path: D + "u2-after-sidebar-390.png" });
  ok("sidebar-390-page-errors", errs);
  await ctx.close();
}

// --- Fix 1 (1280px sanity) + Fix 6 (recent orders table) + Fix 7 payout ------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  await page.screenshot({ path: D + "u2-after-overview-1280.png" });
  // Fix 7: Request payout button colour
  await page.goto(WEB + "/commerce.html?view=seller&tab=finances", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const payoutBtn = await page.$(`button[data-do="seller-payout-new"], [data-do="seller-withdrawal-new"]`);
  const payoutSel = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "Request payout");
    if (!b) return "button not found";
    b.click();
    return "clicked";
  });
  await page.waitForTimeout(1500);
  const payoutBg = await page.evaluate(() => {
    const b = [...document.querySelectorAll("dialog[open] button, dialog button")].find((x) => x.textContent.trim() === "Request payout");
    return b ? getComputedStyle(b).backgroundColor : "modal button not found";
  });
  ok("fix7-request-payout-red", payoutBg === RED ? "PASS " + payoutBg : `bg=${payoutBg} sel=${payoutSel}`);
  await page.screenshot({ path: D + "u2-after-payout-modal.png" });
  await page.keyboard.press("Escape");
  ok("finances-page-errors", errs);
  await ctx.close();
}

// --- Fix 6: recent orders table at 390px ------------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const tbl = await page.evaluate(() => {
    const sec = [...document.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent?.trim() === "Recent orders");
    const w = sec?.querySelector(".table-wrap");
    if (!w) return "no table-wrap in Recent orders";
    const cs = getComputedStyle(w);
    return { scrollW: w.scrollWidth, clientW: w.clientWidth, overflows: w.scrollWidth > w.clientWidth, bgImage: cs.backgroundImage.slice(0, 120) };
  });
  ok("fix6-recent-orders-390", tbl);
  await page.evaluate(() => {
    const sec = [...document.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent?.trim() === "Recent orders");
    sec?.scrollIntoView({ block: "start" });
  });
  await page.waitForTimeout(500);
  await page.screenshot({ path: D + "u2-after-recent-orders-390.png" });
  await ctx.close();
}

// --- Fix 2 + Fix 7 (Save coupon): create flat ৳50 coupon with Percentage 0 --
let couponCode = `U2FLAT${stamp.slice(-4).toUpperCase()}`;
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  await page.goto(WEB + "/commerce.html?view=seller&tab=promotions&sub=coupons", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  await page.evaluate(() => { [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "Create coupon")?.click(); });
  await page.waitForTimeout(1200);
  await page.fill(`[data-form="seller-coupon"] input[name="code"]`, couponCode);
  await page.selectOption(`[data-form="seller-coupon"] select[name="kind"]`, "flat");
  await page.waitForTimeout(400);
  const kindState = await page.evaluate(() => {
    const f = document.querySelector('[data-form="seller-coupon"]');
    const pct = f.querySelector('[name="percent"]');
    const off = f.querySelector('[name="off"]');
    return { percentDisabled: pct.disabled, percentValue: pct.value, offDisabled: off.disabled, percentMin: pct.getAttribute("min") };
  });
  ok("fix2-flat-kind-disables-percent", kindState.percentDisabled && kindState.percentValue === "0" && !kindState.offDisabled ? "PASS" : JSON.stringify(kindState));
  // Type 0 into Percentage anyway (re-enable check: native validation must not block)
  const pctValid = await page.evaluate(() => {
    const pct = document.querySelector('[data-form="seller-coupon"] [name="percent"]');
    pct.disabled = false; pct.value = "0";
    return { valid: pct.checkValidity(), msg: pct.validationMessage };
  });
  ok("fix2-percent-0-native-valid", pctValid.valid ? "PASS" : JSON.stringify(pctValid));
  await page.fill(`[data-form="seller-coupon"] input[name="off"]`, "50");
  const saveBg = await page.evaluate(() => {
    const b = [...document.querySelectorAll('[data-form="seller-coupon"] button')].find((x) => x.textContent.trim() === "Save coupon");
    return b ? getComputedStyle(b).backgroundColor : "not found";
  });
  ok("fix7-save-coupon-red", saveBg === RED ? "PASS " + saveBg : `bg=${saveBg}`);
  await page.screenshot({ path: D + "u2-after-coupon-form.png" });
  await page.evaluate(() => { [...document.querySelectorAll('[data-form="seller-coupon"] button')].find((x) => x.textContent.trim() === "Save coupon")?.click(); });
  await page.waitForTimeout(4000);
  const list = await req("GET", "/api/v1/seller/coupons", sellerTok);
  const mine = (list.json?.data ?? list.json ?? []).find((c) => (c.code ?? "").toUpperCase() === couponCode);
  ok("fix2-flat-coupon-created", mine ? `PASS kind=${mine.kind} percent=${mine.percent} off=${mine.off}` : `NOT in API list: ${JSON.stringify(list.json)?.slice(0, 200)}`);
  // Delete it via UI
  if (mine) {
    await page.goto(WEB + "/commerce.html?view=seller&tab=promotions&sub=coupons", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const delClicked = await page.evaluate((id) => {
      const b = document.querySelector(`button[data-do="seller-coupon-delete"][data-value="${id}"]`);
      if (!b) return false;
      b.click();
      return true;
    }, mine.id);
    await page.waitForTimeout(4000);
    const list2 = await req("GET", "/api/v1/seller/coupons", sellerTok);
    const gone = !(list2.json?.data ?? list2.json ?? []).some((c) => (c.code ?? "").toUpperCase() === couponCode);
    ok("fix2-flat-coupon-deleted-ui", delClicked && gone ? "PASS" : `clicked=${delClicked} gone=${gone}`);
  }
  ok("coupon-page-errors", errs);
  await ctx.close();
}

// --- Fix 3: dispute modal — replace gated while counter-offer pending --------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
  await page.evaluate(() => localStorage.removeItem("nook-market-seller-api-cache"));
  await page.goto(WEB + "/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const opened = await page.evaluate((id) => {
    const b = document.querySelector(`button[data-do="seller-dispute"][data-value="${id}"]`);
    if (!b) return "open-dispute button not found";
    b.click();
    return "clicked";
  }, disputeId);
  await page.waitForTimeout(2500);
  const gate = await page.evaluate(() => {
    const f = document.querySelector('[data-form="seller-dispute-replace"]');
    if (!f) return "replace form not found";
    const btn = f.querySelector("button");
    const note = [...document.querySelectorAll("dialog[open] p")].some((p) => p.textContent.includes("still pending"));
    const acceptBtn = [...document.querySelectorAll('[data-form="seller-dispute-accept"] button')][0];
    return { replaceDisabled: btn.disabled, pendingNote: note, refundBg: acceptBtn ? getComputedStyle(acceptBtn).backgroundColor : "n/a" };
  });
  ok("fix3-replace-gated-pending", gate.replaceDisabled && gate.pendingNote ? "PASS" : JSON.stringify(gate));
  ok("fix7-resolve-refund-red", gate.refundBg === RED ? "PASS " + gate.refundBg : `bg=${gate.refundBg}`);
  await page.screenshot({ path: D + "u2-after-dispute-modal.png" });
  // Submit-side defense: requestSubmit the gated form, dispute must stay open.
  await page.evaluate(() => { document.querySelector('[data-form="seller-dispute-replace"]')?.requestSubmit(); });
  await page.waitForTimeout(3000);
  const dafter = await req("GET", `/api/v1/seller/disputes?per_page=100`, sellerTok);
  const drow2 = (dafter.json?.data?.items ?? dafter.json?.items ?? []).find((d) => d.id === disputeId);
  ok("fix3-submit-defense-still-open", drow2 && drow2.status !== "resolved" && drow2.counter_offer_status === "pending" ? `PASS status=${drow2.status} counter=${drow2.counter_offer_status}` : JSON.stringify(drow2)?.slice(0, 200));
  ok("dispute-page-errors", errs);
  await ctx.close();
}

// --- Fix 7: Confirm receipt (buyer order view, real button) ------------------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), buyerTok);
  await page.goto(WEB + `/commerce.html?view=order&id=${order.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const cr = await page.evaluate(() => {
    const b = document.querySelector('button[data-do="confirm-receipt"]');
    return b ? { present: true, bg: getComputedStyle(b).backgroundColor, text: b.textContent.trim() } : { present: false };
  });
  ok("fix7-confirm-receipt-red", cr.present && cr.bg === RED ? `PASS ${cr.bg}` : JSON.stringify(cr));
  await page.screenshot({ path: D + "u2-after-confirm-receipt.png" });
  ok("order-page-errors", errs);
  await ctx.close();
}

// --- Fix 4: demo hook on seller-as-buyer page --------------------------------
{
  const reg2 = await req("POST", "/api/v1/auth/register", null, { email: buyer2Email, password: BUYER_PW, name: "U2 VBuyer2" });
  const buyer2Tok = reg2.json.data.token;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 150)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), buyer2Tok);
  await page.evaluate(() => { localStorage.removeItem("nook-market-seller-api-cache"); localStorage.removeItem("seller-register-draft"); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const hook = await page.evaluate(() => {
    const b = document.querySelector("[data-demo-login-btn]");
    return b ? { value: b.getAttribute("data-demo-login-btn"), text: b.textContent.trim().slice(0, 50) } : null;
  });
  ok("fix4-demo-hook-present", hook?.value === "demo-seller@nook.demo" ? `PASS ${hook.value}` : JSON.stringify(hook));
  const dialogAuto = await page.evaluate(() => !!document.querySelector("dialog[open]"));
  ok("fix4-no-modal-on-load", dialogAuto === false ? "PASS no dialog auto-opened" : "FAIL dialog open on load");
  await page.evaluate(() => { document.querySelector("[data-demo-login-btn]")?.click(); });
  await page.waitForTimeout(5000);
  const landed = await page.evaluate(() => document.querySelector("#suite-main")?.innerText?.includes("Demo Store") ?? false);
  ok("fix4-demo-button-still-works", landed && page.url().includes("view=seller") ? "PASS landed as Demo Store seller" : `landed=${landed} url=${page.url()}`);
  ok("demo-hook-page-errors", errs);
  await ctx.close();
  const del2 = await req("DELETE", "/api/v1/auth/account", buyer2Tok, { password: BUYER_PW });
  ok("buyer2-cleanup-delete", del2.status);
}

// --- Fix 5: 403 silence — step 6 buyer + stale seller-role buyer ------------
{
  const reg3 = await req("POST", "/api/v1/auth/register", null, { email: `u2-vbuyer3-${stamp}@nook.test`, password: BUYER_PW, name: "U2 VBuyer3" });
  const buyer3Tok = reg3.json.data.token;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  let failed = []; let cerrs = [];
  page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
  page.on("console", (m) => { if (m.type() === "error") cerrs.push(m.text().slice(0, 150)); });
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => localStorage.setItem("nook-token", t), buyer3Tok);
  await page.evaluate(() => { localStorage.removeItem("nook-market-seller-api-cache"); localStorage.removeItem("seller-register-draft"); });
  await page.goto(WEB + "/commerce.html?view=seller-register&step=6", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  ok("fix5-step6-buyer-failed-requests", failed.length === 0 ? "PASS none" : JSON.stringify(failed));
  ok("fix5-step6-buyer-console-errors", cerrs.length === 0 ? "PASS none" : JSON.stringify(cerrs));
  // stale role
  failed = []; cerrs = [];
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    localStorage.setItem("nook-token", t);
    localStorage.setItem("nook-market-seller-api-cache", JSON.stringify({ me: { id: "x", email: "demo-seller@nook.demo", name: "Demo", role: "seller" } }));
  }, buyer3Tok);
  await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  ok("fix5-stale-role-failed-requests", failed.length === 0 ? "PASS none" : JSON.stringify(failed));
  ok("fix5-stale-role-console-errors", cerrs.length === 0 ? "PASS none" : JSON.stringify(cerrs));
  const buyerLanding = await page.evaluate(() => document.querySelector("#suite-main")?.innerText?.includes("signed in as a buyer") ?? false);
  ok("fix5-stale-role-corrects-to-buyer-landing", buyerLanding ? "PASS" : "FAIL still shows seller shell");
  await ctx.close();
  const del3 = await req("DELETE", "/api/v1/auth/account", buyer3Tok, { password: BUYER_PW });
  ok("buyer3-cleanup-delete", del3.status);
}

await browser.close();

// --- Cleanup: buyer1 (order + dispute go with the account) -------------------
const del1 = await req("DELETE", "/api/v1/auth/account", buyerTok, { password: BUYER_PW });
ok("buyer1-cleanup-delete", del1.status);
const relog = await req("POST", "/api/v1/auth/login", null, { email: buyerEmail, password: BUYER_PW });
ok("buyer1-relogin-after-delete-401", relog.status === 401 ? "PASS 401" : `status=${relog.status}`);
const sellerOk = await req("GET", "/api/v1/seller/store", sellerTok);
ok("demo-seller-intact", sellerOk.status === 200 ? "PASS" : `status=${sellerOk.status}`);
fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log("wrote", OUT);
