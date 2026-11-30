// R2 (Loop 16 fix): E2E verify via REAL Chromium render (local :3000/:3001).
// P2: buyer requests a return on a delivered Demo Store order (real UI)
//     -> seller Returns tab lists it (GET /seller/returns) with a working
//     "Open dispute" action. P3: Products tab KYC hint hidden for the
//     VERIFIED demo seller, still shown for a fresh pending-KYC seller.
// Cleanup: dispute resolved via replace (no money moves), both test
// accounts deleted via API, stock + returns total restored to baseline.
// Writes r2-verify.json. No passwords are printed or written to the JSON.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const CLIP_ID = "ca76cf72-8a7e-4298-952e-0c083c2d23a5"; // Black Velvet Bow Hair Clip, 380 BDT, Demo Store
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const SUFFIX = randomUUID().slice(0, 8);
const BUYER = `r2-buyer-${SUFFIX}@nook.test`;
const SELLER = `r2-seller-${SUFFIX}@nook.test`;
const PW = `R2-${randomUUID().slice(0, 12)}!a1`;
const out = { steps: [] };
function log(step, status, detail) {
  out.steps.push({ step, status, detail });
  console.log(`${status === "OK" ? "PASS" : status === "FAIL" ? "FAIL" : "INFO"} ${step} ${detail ?? ""}`);
}
async function api(method, path, token, body) {
  const r = await fetch(API + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 300) };
}
async function loginViaUI(page, email, password) {
  await page.goto(`${BASE}/commerce.html?view=account`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const btn = await page.$('[data-do="sign-in"]');
  if (!btn) return false;
  await btn.click();
  await page.waitForTimeout(1500);
  await page.fill('form[data-auth-form="login"] input[name="email"]', email);
  await page.fill('form[data-auth-form="login"] input[name="password"]', password);
  await page.click('form[data-auth-form="login"] button[type="submit"]');
  await page.waitForTimeout(3500);
  return true;
}

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- Setup: fresh buyer + COD order on Demo Store ----------
const reg = await api("POST", "/api/v1/auth/register", null, { name: "R2 Buyer", email: BUYER, password: PW });
const buyerToken = reg.json?.data?.token ?? null;
log("setup-buyer-register", reg.status === 201 && buyerToken ? "OK" : "FAIL", `status=${reg.status}`);
const addr = await api("POST", "/api/v1/addresses", buyerToken, { label: "Home", recipient: "R2 Buyer", phone: "01733333333", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1200", is_default: true });
const addressId = addr.json?.data?.id ?? null;
log("setup-buyer-address", addressId ? "OK" : "FAIL", `id=${addressId}`);
const prodBefore = await api("GET", `/api/v1/products/${CLIP_ID}`, null);
const stockBefore = prodBefore.json?.data?.stock ?? prodBefore.json?.stock ?? null;
await api("POST", "/api/v1/cart", buyerToken, { product_id: CLIP_ID, qty: 1 });
const co = await api("POST", "/api/v1/checkout", buyerToken, { address_id: addressId, phone: "01733333333", payment_method: "cod" });
const order = co.json?.data?.orders?.[0] ?? null;
log("setup-order-checkout", order ? "OK" : "FAIL", order ? `order=${order.order_number} id=${order.id} total=${order.total}` : co.text.slice(0, 200));
out.order = order ? { id: order.id, order_number: order.order_number, total: order.total } : null;
out.stockBefore = stockBefore;

// ---------- Seller token via UI demo login (no password needed) ----------
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
sp.on("pageerror", (e) => log("seller-pageerror", "INFO", String(e).split("\n")[0].slice(0, 150)));
await sp.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(4000);
const demoBtn = await sp.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await sp.waitForTimeout(5000); }
const sellerToken = await sp.evaluate(() => localStorage.getItem("nook-token"));
log("setup-seller-token-via-ui", sellerToken ? "OK" : "FAIL", sellerToken ? "demo seller logged in via UI" : "no token");

// Baseline: returns total before this test's return exists.
const baseReturns = await api("GET", "/api/v1/seller/returns?per_page=100", sellerToken);
const baseTotal = baseReturns.json?.total ?? baseReturns.json?.data?.total ?? null;
log("baseline-returns-total", baseReturns.status === 200 ? "OK" : "FAIL", `status=${baseReturns.status} total=${baseTotal}`);
out.baselineReturnsTotal = baseTotal;

// ---------- Seller moves the order to delivered (real API, seller token) ----------
let delivered = false;
for (const [status, extra] of [["confirmed", {}], ["shipped", { courier: "Pathao", tracking_number: "R2TRACK123" }], ["delivered", {}]]) {
  const r = await api("PATCH", `/api/v1/seller/orders/${order.id}/status`, sellerToken, { status, ...extra });
  log(`setup-order-${status}`, r.status === 200 ? "OK" : "FAIL", `status=${r.status} ${r.text.slice(0, 120)}`);
  delivered = r.status === 200;
}
out.delivered = delivered;

// ---------- Buyer requests a RETURN via real UI ----------
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const bp = await bctx.newPage();
bp.on("pageerror", (e) => log("buyer-pageerror", "INFO", String(e).split("\n")[0].slice(0, 150)));
await loginViaUI(bp, BUYER, PW);
await bp.goto(`${BASE}/commerce.html?view=order&id=${order.id}`, { waitUntil: "domcontentloaded" });
await bp.waitForTimeout(3500);
const retBtn = await bp.$('[data-do="return"]');
log("buyer-return-button-on-delivered-order", retBtn ? "OK" : "FAIL", retBtn ? "present ('Request a return')" : "missing");
let disputeId = null;
if (retBtn) {
  await retBtn.click();
  await bp.waitForTimeout(2000);
  const form = await bp.evaluate(() => {
    const f = document.querySelector('form[data-form="dispute"]');
    if (!f) return { form: false };
    return { form: true, claimReturn: !!f.querySelector('input[name="claimType"][value="return"]:checked'), hasReason: !!f.querySelector('textarea[name="reason"]') };
  });
  log("buyer-return-form", form.form && form.claimReturn ? "OK" : "FAIL", JSON.stringify(form));
  if (form.form) {
    await bp.fill('form[data-form="dispute"] textarea[name="reason"]', "R2 test return — wrong size, want a return");
    await bp.click('form[data-form="dispute"] button[type="submit"], form[data-form="dispute"] button.solid');
    await bp.waitForTimeout(3500);
    await bp.screenshot({ path: DIR + "r2-buyer-return-submitted.png" });
  }
}
const dlist = await api("GET", "/api/v1/disputes", buyerToken);
const dispute = (dlist.json?.items ?? dlist.json?.data?.items ?? dlist.json?.data ?? []).find((x) => x.order_id === order.id);
disputeId = dispute?.id ?? null;
log("buyer-return-dispute-exists", dispute && dispute.type === "return" ? "OK" : "FAIL", dispute ? `id=${dispute.id} type=${dispute.type} status=${dispute.status}` : `GET /disputes -> ${dlist.status}`);
out.dispute = dispute ? { id: dispute.id, type: dispute.type, status: dispute.status } : null;
await bctx.close();

// ---------- P2: seller Returns tab in real Chromium ----------
// Baseline check via API first (endpoint must list it).
const retList = await api("GET", "/api/v1/seller/returns?per_page=100", sellerToken);
const retItems = retList.json?.items ?? retList.json?.data?.items ?? [];
const retFound = retItems.some((x) => x.id === disputeId);
log("api-returns-lists-new-return", retFound ? "OK" : "FAIL", `status=${retList.status} total=${retList.json?.total} found=${retFound}`);
await sp.goto(`${BASE}/commerce.html?view=seller&tab=returns`, { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(4500);
await sp.screenshot({ path: DIR + "r2-returns-tab.png" });
const returnsText = await sp.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n/g, " | "));
log("ui-returns-tab-lists-order", returnsText.includes(order.order_number) ? "OK" : "FAIL", returnsText.slice(0, 600));
const openBtn = await sp.$(`[data-do="seller-dispute"][data-value="${disputeId}"]`);
log("ui-returns-open-dispute-button", openBtn ? "OK" : "FAIL", openBtn ? "present, wires to dispute" : "missing");
if (openBtn) {
  await openBtn.click();
  await sp.waitForTimeout(3000);
  await sp.screenshot({ path: DIR + "r2-returns-dispute-modal.png" });
  const modal = await sp.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    return dlg ? { text: dlg.innerText.slice(0, 500), hasReply: !!dlg.querySelector('form[data-form="seller-dispute-reply"]'), hasAccept: !!dlg.querySelector('form[data-form="seller-dispute-accept"]'), hasReplace: !!dlg.querySelector('form[data-form="seller-dispute-replace"]') } : null;
  });
  log("ui-returns-dispute-modal", modal && modal.hasAccept && modal.hasReplace ? "OK" : "FAIL", JSON.stringify(modal));
  await sp.keyboard.press("Escape");
  await sp.waitForTimeout(1000);
}

// ---------- P3: Products tab hint — VERIFIED seller (demo) must NOT show it ----------
await sp.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(4500);
await sp.screenshot({ path: DIR + "r2-products-verified.png" });
const prodText = await sp.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n/g, " | "));
const hintShownVerified = prodText.includes("Publishing needs approved verification");
const bannerOk = prodText.includes("Verification approved");
log("ui-products-hint-hidden-verified", !hintShownVerified && bannerOk ? "OK" : "FAIL", `hintShown=${hintShownVerified} bannerApproved=${bannerOk} :: ${prodText.slice(0, 300)}`);
await sctx.close();

// ---------- P3: fresh pending-KYC seller — hint MUST show ----------
const sreg = await api("POST", "/api/v1/seller/register", null, {
  account: { name: "R2 Seller", email: SELLER, password: PW, phone: "01744444444" },
  store_type: "marketplace", agreement_accepted: true,
  store: { name: `R2 Test Store ${SUFFIX}`, description: "R2 probe store — deleted after verification." },
  payout: { method: "bKash", account: "01744444444" },
});
const freshToken = sreg.json?.data?.token ?? null;
log("setup-fresh-seller-register", sreg.status === 200 && freshToken ? "OK" : "FAIL", `status=${sreg.status} ${freshToken ? "" : sreg.text.slice(0, 150)}`);
const kyc = await api("GET", "/api/v1/seller/kyc", freshToken);
log("setup-fresh-seller-kyc-pending", kyc.json?.data?.status === "pending" ? "OK" : "FAIL", `status=${kyc.json?.data?.status}`);
const fctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const fp = await fctx.newPage();
fp.on("pageerror", (e) => log("fresh-seller-pageerror", "INFO", String(e).split("\n")[0].slice(0, 150)));
await loginViaUI(fp, SELLER, PW);
await fp.goto(`${BASE}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
await fp.waitForTimeout(4500);
await fp.screenshot({ path: DIR + "r2-products-pending.png" });
const freshText = await fp.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n/g, " | "));
log("ui-products-hint-shown-pending", freshText.includes("Publishing needs approved verification") ? "OK" : "FAIL", freshText.slice(0, 300));
await fctx.close();

// ---------- Cleanup: resolve dispute via replace (no money), delete test accounts ----------
if (disputeId) {
  const res = await api("POST", `/api/v1/seller/disputes/${disputeId}/resolve`, sellerToken, { resolution: "replace", note: "R2 probe cleanup — replacement, no money moves" });
  log("cleanup-dispute-resolve-replace", res.status === 200 ? "OK" : "FAIL", `status=${res.status} ${res.text.slice(0, 150)}`);
  out.resolveStatus = res.json?.data?.status ?? null;
}
const delBuyer = await api("DELETE", "/api/v1/auth/account", buyerToken, { password: PW });
log("cleanup-buyer-deleted", delBuyer.status === 200 ? "OK" : "FAIL", `status=${delBuyer.status} ${delBuyer.text.slice(0, 120)}`);
const delSeller = await api("DELETE", "/api/v1/auth/account", freshToken, { password: PW });
log("cleanup-fresh-seller-deleted", delSeller.status === 200 ? "OK" : "FAIL", `status=${delSeller.status} ${delSeller.text.slice(0, 120)}`);
const loginAfter = await api("POST", "/api/v1/auth/login", null, { email: BUYER, password: PW });
log("cleanup-buyer-login-401", loginAfter.status === 401 || loginAfter.status === 429 ? "OK" : "FAIL", `status=${loginAfter.status}`);
const prodAfter = await api("GET", `/api/v1/products/${CLIP_ID}`, null);
const stockAfter = prodAfter.json?.data?.stock ?? prodAfter.json?.stock ?? null;
log("cleanup-stock-restored", stockAfter === stockBefore ? "OK" : "FAIL", `before=${stockBefore} after=${stockAfter}`);
out.stockAfter = stockAfter;
const retAfter = await api("GET", "/api/v1/seller/returns?per_page=100", sellerToken);
const totalAfter = retAfter.json?.total ?? null;
log("cleanup-returns-total-restored", totalAfter === baseTotal ? "OK" : "FAIL", `before=${baseTotal} after=${totalAfter}`);
out.returnsTotalAfter = totalAfter;

await browser.close();
writeFileSync(DIR + "r2-verify.json", JSON.stringify(out, null, 2));
console.log("WROTE r2-verify.json");
