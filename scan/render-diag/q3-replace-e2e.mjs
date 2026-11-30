// Q3 Fix-1 E2E: buyer opens a dispute via the REAL UI -> seller resolves
// with "Resolve with replacement" via the REAL UI -> API shows resolved/replace.
// Setup (register/cart/address/checkout) via API; dispute open + resolve via UI.
// Cleanup: delete the test buyer via API (orders go with it). Writes q3-replace.json.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const EMAIL = "q3-buyer@nook.demo";
const PW = "Q3-Test-2026!";
const out = { steps: [] };
function log(step, status, detail) {
  out.steps.push({ step, status, detail });
  console.log(`${status === "OK" ? "PASS" : status === "FAIL" ? "FAIL" : "INFO"} ${step} ${status} ${detail ?? ""}`);
}
async function api(method, path, token, body) {
  const r = await fetch(API + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 400) };
}

// ---------- setup via API ----------
let reg = await api("POST", "/api/v1/auth/register", null, { email: EMAIL, name: "Q3 Buyer", password: PW, phone: "01700000003" });
let buyerToken = reg.json?.data?.token;
if (!buyerToken) {
  const login = await api("POST", "/api/v1/auth/login", null, { email: EMAIL, password: PW });
  buyerToken = login.json?.data?.token;
  log("buyer-register-or-login", buyerToken ? "OK" : "FAIL", `register=${reg.status} login=${login.status}`);
} else log("buyer-register", "OK", `201 ${EMAIL}`);
if (!buyerToken) { writeFileSync(DIR + "q3-replace.json", JSON.stringify(out, null, 2)); process.exit(1); }

let d0 = await api("GET", "/api/v1/disputes", buyerToken);
const existingDispute = (d0.json?.data?.items ?? d0.json?.items ?? d0.json?.data ?? []).find((x) => ["open", "waiting_seller"].includes(x.status));
let order = null;
let prod = null;
if (existingDispute) {
  log("reuse-existing-dispute", "OK", `dispute=${existingDispute.id} order=${existingDispute.order_id} status=${existingDispute.status} — skipping new order`);
  order = { id: existingDispute.order_id };
  out.order = { id: order.id, reused: true };
} else {
// cheapest in-stock product (keeps the money side trivial)
const prods = await api("GET", "/api/v1/products?per_page=20&sort=price", buyerToken);
const items = prods.json?.data?.items ?? prods.json?.items ?? [];
const prod0 = items.filter((x) => x.store_id === "demo-store" && (x.stock ?? 0) > 0).sort((a, b) => a.price - b.price)[0];
prod = prod0;
log("pick-product", prod ? "OK" : "FAIL", prod ? `${prod.name} ৳${prod.price} stock=${prod.stock} id=${prod.id}` : prods.text.slice(0, 200));
out.product = prod ? { id: prod.id, name: prod.name, price: prod.price, stockBefore: prod.stock } : null;
const cart = await api("POST", "/api/v1/cart", buyerToken, { product_id: prod.id, qty: 1 });
log("cart-add", cart.status === 200 || cart.status === 201 ? "OK" : "FAIL", `${cart.status} ${cart.text.slice(0, 200)}`);
const addr = await api("POST", "/api/v1/addresses", buyerToken, { recipient: "Q3 Buyer", phone: "01700000003", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1212", is_default: true });
log("address-create", addr.status === 201 ? "OK" : "FAIL", `${addr.status} ${addr.text.slice(0, 200)}`);
const addrId = addr.json?.data?.id;
const co = await api("POST", "/api/v1/checkout", buyerToken, { address_id: addrId, payment_method: "cod" });
order = co.json?.data?.orders?.[0] ?? co.json?.orders?.[0];
log("checkout-cod", order ? "OK" : "FAIL", order ? `${order.order_number ?? order.number} id=${order.id} total=${order.total}` : `${co.status} ${co.text.slice(0, 300)}`);
out.order = order ? { id: order.id, number: order.order_number ?? order.number, total: order.total } : null;
} // end else (no existing dispute)
if (!order) { writeFileSync(DIR + "q3-replace.json", JSON.stringify(out, null, 2)); process.exit(1); }

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- BUYER: open dispute via UI (skipped when reusing an existing dispute) ----------
if (!existingDispute) {
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const bp = await bctx.newPage();
bp.on("pageerror", (e) => log("buyer-pageerror", "INFO", String(e).split("\n")[0].slice(0, 200)));
await bp.goto(`${BASE}/commerce.html?view=account`, { waitUntil: "domcontentloaded" });
await bp.waitForTimeout(3000);
const signinBtn = await bp.$('[data-do="sign-in"]');
if (signinBtn) {
  await signinBtn.click(); await bp.waitForTimeout(1500);
  await bp.fill('form[data-auth-form="login"] input[name="email"]', EMAIL);
  await bp.fill('form[data-auth-form="login"] input[name="password"]', PW);
  await bp.click('form[data-auth-form="login"] button[type="submit"]');
  await bp.waitForTimeout(3500);
}
await bp.goto(`${BASE}/commerce.html?view=order&id=${order.id}`, { waitUntil: "domcontentloaded" });
await bp.waitForTimeout(3500);
const openBtn = await bp.$('[data-do="dispute"]');
log("buyer-open-dispute-button", openBtn ? "OK" : "FAIL", openBtn ? "present" : "missing");
if (openBtn) {
  await openBtn.click(); await bp.waitForTimeout(2000);
  await bp.screenshot({ path: DIR + "q3-buyer-dispute-form.png" });
  const formState = await bp.evaluate(() => {
    const f = document.querySelector('form[data-form="dispute"]');
    if (!f) return { form: false };
    return { form: true, types: [...f.querySelectorAll('select[name="disputeType"] option')].map((o) => o.value) };
  });
  log("buyer-dispute-form", formState.form ? "OK" : "FAIL", JSON.stringify(formState));
  if (formState.form) {
    if (formState.types.includes("damaged")) await bp.selectOption('form[data-form="dispute"] select[name="disputeType"]', "damaged");
    await bp.fill('form[data-form="dispute"] textarea[name="reason"]', "Q3 Loop 15 test: item arrived damaged — asking for a replacement.");
    await bp.click('form[data-form="dispute"] button[type="submit"], form[data-form="dispute"] button.solid');
    await bp.waitForTimeout(3500);
    await bp.screenshot({ path: DIR + "q3-buyer-dispute-after-submit.png" });
  }
}
await bctx.close();
} // end buyer UI (skipped when reusing an existing dispute)
let d = await api("GET", "/api/v1/disputes", buyerToken);
const dispute = existingDispute ?? (d.json?.data?.items ?? d.json?.items ?? d.json?.data ?? []).find((x) => x.order_id === order.id);
log("buyer-dispute-exists-api", dispute ? "OK" : "FAIL", dispute ? `id=${dispute.id} status=${dispute.status}` : `${d.status} ${d.text.slice(0, 200)}`);
out.dispute = dispute ? { id: dispute.id, status: dispute.status } : null;
if (!dispute) { await browser.close(); writeFileSync(DIR + "q3-replace.json", JSON.stringify(out, null, 2)); process.exit(1); }

// ---------- SELLER: resolve with replacement via UI ----------
const sellerLogin = await api("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const sellerToken = sellerLogin.json?.data?.token;
const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const sp = await sctx.newPage();
sp.on("pageerror", (e) => log("seller-pageerror", "INFO", String(e).split("\n")[0].slice(0, 200)));
await sp.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(4000);
const demoBtn = await sp.$('[data-do="seller-demo-login"]');
if (demoBtn) { await demoBtn.click(); await sp.waitForTimeout(5000); }
await sp.goto(`${BASE}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
await sp.waitForTimeout(4000);
const openBtn2 = await sp.$(`[data-do="seller-dispute"][data-value="${dispute.id}"]`);
log("seller-open-dispute-button", openBtn2 ? "OK" : "FAIL", openBtn2 ? "found row for our dispute" : "row missing — dispute not listed");
if (openBtn2) {
  await openBtn2.click(); await sp.waitForTimeout(3000);
  await sp.screenshot({ path: DIR + "q3-seller-dispute-modal.png" });
  const modal = await sp.evaluate(() => {
    const dlg = document.querySelector("dialog[open]");
    if (!dlg) return { open: false };
    return {
      open: true,
      hasReplace: !!dlg.querySelector('form[data-form="seller-dispute-replace"]'),
      hasRefund: !!dlg.querySelector('form[data-form="seller-dispute-accept"]'),
      hasReject: !!dlg.querySelector('form[data-form="seller-dispute-reject"]'),
      replaceBtnText: dlg.querySelector('form[data-form="seller-dispute-replace"] button')?.textContent?.trim() ?? null,
    };
  });
  log("seller-modal-has-replace-option", modal.open && modal.hasReplace ? "OK" : "FAIL", JSON.stringify(modal));
  out.sellerModal = modal;
  if (modal.hasReplace) {
    await sp.fill('dialog[open] form[data-form="seller-dispute-replace"] input[name="note"]', "Q3 test: replacement ships within 3 working days.");
    await sp.click('dialog[open] form[data-form="seller-dispute-replace"] button.solid');
    await sp.waitForTimeout(3500);
    await sp.screenshot({ path: DIR + "q3-seller-dispute-after-replace.png" });
    d = await api("GET", `/api/v1/seller/disputes/${dispute.id}`, sellerToken);
    const resolved = d.json?.data?.status === "resolved" && d.json?.data?.resolution === "replace";
    log("seller-resolve-replace-api", resolved ? "OK" : "FAIL", `status=${d.json?.data?.status} resolution=${d.json?.data?.resolution} refund_amount=${d.json?.data?.refund_amount} note=${d.json?.data?.resolution_note ?? d.json?.data?.note}`);
    out.resolve = { status: d.json?.data?.status, resolution: d.json?.data?.resolution, refund_amount: d.json?.data?.refund_amount };
    // stock restored? (replace returns the item to inventory, B4-10)
    // only checkable on the fresh-order path where we know the product
    if (prod) {
      const after = await api("GET", `/api/v1/products/${prod.id}`, buyerToken);
      const stockAfter = after.json?.data?.stock ?? after.json?.stock;
      log("stock-after-replace", stockAfter === prod.stock ? "OK" : "INFO", `before=${prod.stock} after=${stockAfter}`);
      out.stockAfter = stockAfter;
    }
    // disputes list shows Resolved
    await sp.goto(`${BASE}/commerce.html?view=seller&tab=returns&sub=disputes`, { waitUntil: "domcontentloaded" });
    await sp.waitForTimeout(3500);
    await sp.screenshot({ path: DIR + "q3-seller-disputes-list-resolved.png" });
    const listText = await sp.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
    log("seller-disputes-list-resolved", /Resolved/.test(listText) ? "OK" : "FAIL", listText.slice(0, 200).replace(/\n/g, " | "));
  }
}
await sctx.close();
await browser.close();

// ---------- cleanup: delete test buyer (orders go with it) ----------
const del = await api("DELETE", "/api/v1/auth/account", buyerToken);
log("cleanup-delete-buyer", del.status === 200 ? "OK" : "FAIL", `${del.status} ${del.text.slice(0, 300)}`);
out.cleanup = { deleteBuyer: del.status, body: del.json?.data ?? del.text.slice(0, 200) };
const meAfter = await api("GET", "/api/v1/auth/me", buyerToken);
log("cleanup-login-dead", meAfter.status === 401 ? "OK" : "FAIL", `me=${meAfter.status}`);
writeFileSync(DIR + "q3-replace.json", JSON.stringify(out, null, 2));
console.log("WROTE q3-replace.json");
