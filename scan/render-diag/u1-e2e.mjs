// U1 Loop 18 E2E: fresh buyer register (UI) -> order -> P3-2 coupon
// remove -> dispute (UI) -> seller counter-offer (UI) -> buyer accepts
// from ORDER DETAIL (F-8, UI). Cleanup: delete buyer via API.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const EMAIL = "u1-buyer@nook.demo";
const PW = "U1-Buyer-2026!";
const log = [];
const errs = [];
const step = (name, ok, detail = "") => { log.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };
const api = async (path, token, opts = {}) => {
  const r = await fetch(`${API}${path}`, { ...opts, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
let buyerToken = null;
let orderId = null;
let orderNumber = null;
let disputeId = null;
try {
  // 0. make sure no stale account
  const stale = await api("/api/v1/auth/login", null, { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW }) });
  if (stale.status === 200) {
    const t = stale.body.data.token;
    await api("/api/v1/auth/account", t, { method: "DELETE", body: JSON.stringify({ password: PW }) });
    console.log("stale u1 buyer deleted");
  }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("buyer: " + String(e).split("\n")[0].slice(0, 160)));
  // 1. register via UI
  await page.goto(`${B}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await page.click('[data-header="account"]');
  await page.waitForTimeout(600);
  await page.click('[data-account="register"]');
  await page.waitForTimeout(800);
  const regForm = await page.$('[data-auth-form="register"]');
  step("register modal opens", !!regForm);
  await page.fill('[data-auth-form="register"] input[name="name"]', "U1 Buyer");
  await page.fill('[data-auth-form="register"] input[name="email"]', EMAIL);
  await page.fill('[data-auth-form="register"] input[name="password"]', PW);
  await page.fill('[data-auth-form="register"] input[name="phone"]', "01712345678");
  await page.click('[data-auth-form="register"] button[type="submit"]');
  await page.waitForTimeout(3000);
  buyerToken = await page.evaluate(() => localStorage.getItem("nook-token"));
  step("buyer registered via UI (token issued)", !!buyerToken);
  // 2. add to cart via PDP UI
  await page.goto(`${B}/commerce.html?view=product&id=${PDP}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await page.click('[data-do="add-detail"]');
  await page.waitForTimeout(2500);
  // 3. checkout: P3-2 apply NOOKBF370 then remove, input must clear
  await page.goto(`${B}/commerce.html?view=checkout`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  await page.click("details.promo-collapse summary");
  await page.waitForTimeout(400);
  await page.fill('[data-form="coupon"] input[name="code"]', "NOOKBF370");
  await page.click('[data-form="coupon"] button.quiet');
  await page.waitForTimeout(3000);
  const afterApply = await page.evaluate(() => ({
    status: document.querySelector("#coupon-status")?.innerText ?? "",
    applied: document.querySelector("#applied-coupons")?.innerText ?? "",
  }));
  step("NOOKBF370 applied at checkout", afterApply.applied.includes("NOOKBF370"), JSON.stringify(afterApply).slice(0, 200));
  const rmBtn = await page.$('[data-do="remove-coupon"]');
  step("remove-coupon button present", !!rmBtn);
  if (rmBtn) {
    await rmBtn.click();
    await page.waitForTimeout(2500);
    const afterRemove = await page.evaluate(() => ({
      input: document.querySelector('[data-form="coupon"] input[name="code"]')?.value ?? null,
      applied: document.querySelector("#applied-coupons")?.innerText ?? "",
    }));
    step("P3-2 input cleared after remove", afterRemove.input === "", JSON.stringify(afterRemove).slice(0, 200));
    await page.screenshot({ path: `${OUT}/u1-e2e-p32-after-remove.png` });
  }
  // 4. place order via UI
  await page.fill('[data-form="checkout"] input[name="recipient"]', "U1 Buyer");
  await page.fill('[data-form="checkout"] input[name="phone"]', "01712345678");
  await page.fill('[data-form="checkout"] input[name="address"]', "House 1, Road 1, Dhanmondi");
  await page.selectOption('[data-form="checkout"] select[name="state"]', "Dhaka");
  await page.selectOption('[data-form="checkout"] select[name="city"]', "Dhaka");
  await page.fill('[data-form="checkout"] input[name="zip"]', "1205");
  await page.click('[data-form="checkout"] button.solid');
  await page.waitForTimeout(5000);
  const confText = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  const m = confText.match(/NK-\d{8}-\d{4}/);
  orderNumber = m ? m[0] : null;
  step("order placed via UI", !!orderNumber, "order=" + orderNumber + " url=" + page.url());
  await page.screenshot({ path: `${OUT}/u1-e2e-confirmation.png` });
  // 5. resolve order id via API
  const orders = await api("/api/v1/orders?per_page=20", buyerToken);
  const ord = (orders.body.items ?? []).find((o) => o.order_number === orderNumber);
  orderId = ord?.id ?? null;
  step("order id resolved", !!orderId, String(orderId));
  // 6. open dispute via UI from order detail
  await page.goto(`${B}/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const dispBtn = await page.$('[data-do="dispute"]');
  step("Open dispute button on order detail", !!dispBtn);
  await dispBtn.click();
  await page.waitForTimeout(1000);
  await page.selectOption('#suite-dialog form[data-form="dispute"] select[name="disputeType"]', "refund");
  await page.fill('#suite-dialog form[data-form="dispute"] textarea[name="reason"]', "Item arrived damaged, want a refund.");
  await page.click('#suite-dialog form[data-form="dispute"] button.solid');
  await page.waitForTimeout(3000);
  const disputes = await api("/api/v1/disputes", buyerToken);
  const d = (disputes.body.items ?? disputes.body ?? []).find((x) => x.order_id === orderId);
  disputeId = d?.id ?? null;
  step("dispute opened via UI", !!disputeId, String(disputeId));
  await ctx.close();
} catch (e) {
  step("buyer phase threw", false, String(e).split("\n")[0].slice(0, 200));
  errs.push("buyer-phase: " + String(e).split("\n")[0]);
}
// 7. seller counter-offers 100 via UI
try {
  const sellerLogin = await api("/api/v1/auth/login", null, { method: "POST", body: JSON.stringify({ email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" }) });
  const sellerTok = sellerLogin.body.data.token;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), sellerTok);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("seller: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const btn = await page.$(`[data-do="seller-dispute"][data-value="${disputeId}"]`);
  step("seller dispute row present", !!btn);
  if (btn) {
    await btn.click();
    await page.waitForTimeout(2000);
    const forms = await page.evaluate(() => [...document.querySelectorAll("#suite-dialog form")].map((f) => f.getAttribute("data-form")));
    step("seller dispute modal forms", forms.includes("seller-dispute-refund"), JSON.stringify(forms));
    await page.fill('#suite-dialog form[data-form="seller-dispute-refund"] input[name="amount"]', "100");
    await page.click('#suite-dialog form[data-form="seller-dispute-refund"] button');
    await page.waitForTimeout(3000);
    const dlgOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
    step("counter-offer submit closes modal", !dlgOpen);
    await page.screenshot({ path: `${OUT}/u1-e2e-seller-counter.png` });
  }
  await ctx.close();
} catch (e) {
  step("seller phase threw", false, String(e).split("\n")[0].slice(0, 200));
  errs.push("seller-phase: " + String(e).split("\n")[0]);
}
// 8. buyer accepts from ORDER DETAIL (F-8)
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), buyerToken);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push("buyer2: " + String(e).split("\n")[0].slice(0, 160)));
  await page.goto(`${B}/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const secText = await page.evaluate(() => {
    const h3 = [...document.querySelectorAll("h3")].find((x) => x.innerText.trim() === "Dispute");
    return h3 ? h3.parentElement.innerText.slice(0, 600) : null;
  });
  step("F-8 dispute section on order detail", !!secText && secText.includes("Counter-offer"), (secText ?? "").replace(/\n/g, " | ").slice(0, 300));
  await page.screenshot({ path: `${OUT}/u1-e2e-f8-order-detail.png` });
  const acceptBtn = await page.$(`[data-do="dispute-counter-accept"][data-value="${disputeId}"]`);
  step("F-8 Accept button on order detail", !!acceptBtn);
  if (acceptBtn) {
    await acceptBtn.click();
    await page.waitForTimeout(1000);
    const modalTxt = await page.evaluate(() => document.querySelector("#suite-dialog")?.innerText ?? "");
    step("accept confirm modal shows ৳100", modalTxt.includes("Accept this counter-offer?") && modalTxt.includes("৳100"), modalTxt.slice(0, 140).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/u1-e2e-f8-accept-confirm.png` });
    await page.click(`[data-do="dispute-counter-accept-confirm"][data-value="${disputeId}"]`);
    await page.waitForTimeout(3000);
    const after = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
    step("F-8 dispute resolved with ৳100 refund after accept", after.includes("Counter-offer ৳100 — accepted") && after.includes("Resolved"), after.slice(0, 400).replace(/\n/g, " | "));
    await page.screenshot({ path: `${OUT}/u1-e2e-f8-after-accept.png`, fullPage: true });
  }
  // F-3 bn timeline on this fresh order
  await page.evaluate(() => localStorage.setItem("nook-market-store-language", "bn"));
  await page.goto(`${B}/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  const tl = await page.evaluate(() => document.querySelector(".order-timeline")?.innerText ?? "");
  step("F-3 fresh order timeline in bn", tl.includes("অর্ডার দেওয়া হয়েছে — অর্ডার দেওয়া হয়েছে"), tl.replace(/\n/g, " | ").slice(0, 200));
  await page.screenshot({ path: `${OUT}/u1-e2e-f3-bn.png` });
  await ctx.close();
} catch (e) {
  step("accept phase threw", false, String(e).split("\n")[0].slice(0, 200));
  errs.push("accept-phase: " + String(e).split("\n")[0]);
}
// 9. cleanup: delete buyer via API
try {
  const del = await api("/api/v1/auth/account", buyerToken, { method: "DELETE", body: JSON.stringify({ password: PW }) });
  step("buyer account deleted via API", del.status === 200 || del.status === 204, "status=" + del.status);
  const relogin = await api("/api/v1/auth/login", null, { method: "POST", body: JSON.stringify({ email: EMAIL, password: PW }) });
  step("deleted buyer cannot log in", relogin.status !== 200, "status=" + relogin.status);
} catch (e) {
  step("cleanup threw", false, String(e).split("\n")[0].slice(0, 160));
}
console.log("PAGEERRORS:", JSON.stringify(errs));
console.log("ORDER:", orderNumber, orderId, "DISPUTE:", disputeId);
await browser.close();
