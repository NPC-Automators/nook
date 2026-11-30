// W3 Loop-3 verification: seller notifications, withdrawals, finances
// tiles, coupons Delete/Used/Select, checkout-preview friendly 400.
// API setup via :3001, renders via Playwright against local :3000.
// Usage: node scan/render-diag/w3-verify.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";

const API = "http://127.0.0.1:3001";
const WEB = "http://127.0.0.1:3000";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/w3-verify.json";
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
  return { status: res.status, json, text: text.slice(0, 400) };
}

const stamp = Date.now().toString(36);
const buyerEmail = `w3-buyer-${stamp}@nook.test`;
const BUYER_PW = "W3-Verify-2026!";

// --- 1. seller login -------------------------------------------------------
const sellerLogin = await req("POST", "/api/v1/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
if (sellerLogin.status !== 200) throw new Error("seller login failed: " + sellerLogin.text);
const sellerTok = sellerLogin.json.data.token;
ok("seller-login", sellerLogin.status === 200);

// --- 2. buyer register + address + cart ------------------------------------
const reg = await req("POST", "/api/v1/auth/register", null, { email: buyerEmail, password: BUYER_PW, name: "W3 Buyer" });
if (reg.status !== 201 && reg.status !== 200) throw new Error("buyer register failed: " + reg.text);
const buyerTok = reg.json.data.token;
ok("buyer-register", buyerEmail);
const addr = await req("POST", "/api/v1/addresses", buyerTok, {
  recipient: "W3 Buyer", phone: "01700000001", address_line: "1 W3 Test Road",
  city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1200",
});
if (addr.status !== 201 && addr.status !== 200) throw new Error("address failed: " + addr.text);
const addressId = addr.json.data.id;
ok("buyer-address", addressId);

// Pick a cheap in-stock Demo Store product.
const prods = await req("GET", "/api/v1/stores/demo-store/products?per_page=100", null);
const prod = (prods.json?.items ?? prods.json?.data?.items ?? prods.json?.data ?? []).find((p) => p.stock > 0 && p.price <= 1000);
if (!prod) throw new Error("no cheap demo-store product found");
ok("demo-product", `${prod.name} ৳${prod.price} stock ${prod.stock}`);
const cart = await req("POST", "/api/v1/cart", buyerTok, { product_id: prod.id, qty: 1 });
if (cart.status !== 200 && cart.status !== 201) throw new Error("add to cart failed: " + cart.text);

// --- 3. preview with blank address_id -> friendly 400 (item 6) ------------
const blankPrev = await req("POST", "/api/v1/checkout/preview", buyerTok, { address_id: "   " });
ok("preview-blank-address-400", blankPrev.status === 400 && (blankPrev.json?.error?.message ?? "").includes("delivery address is required") ? "PASS" : `status=${blankPrev.status} body=${blankPrev.text}`);

// --- 4. checkout -> order on Demo Store ------------------------------------
const co = await req("POST", "/api/v1/checkout", buyerTok, { address_id: addressId, phone: "01700000001", payment_method: "bkash" });
if (co.status !== 200 && co.status !== 201) throw new Error("checkout failed: " + co.text);
const order = co.json.data.orders.find((o) => o.store_name === "Demo Store") ?? co.json.data.orders[0];
ok("order-placed", `${order.order_number} total ৳${order.total}`);

// --- 5. seller notification exists (item 1, API) ---------------------------
const notifs = await req("GET", "/api/v1/notifications?per_page=100", sellerTok);
const feed = notifs.json?.data?.items ?? notifs.json?.items ?? [];
const mine = feed.find((n) => n.order_id === order.id);
ok("seller-notification-api", mine ? `PASS "${mine.title}" target=${mine.target_url}` : `MISSING (feed has ${feed.length})`);

// --- 6. withdrawal via API (setup for item 2 render) -----------------------
const fin0 = await req("GET", "/api/v1/seller/finances", sellerTok);
ok("finances-api", `gross=${fin0.json?.data?.gross_revenue} fee=${fin0.json?.data?.fee_5_percent} net=${fin0.json?.data?.net_revenue} refunded=${fin0.json?.data?.refunded_total} withdrawn=${fin0.json?.data?.withdrawn_total} avail=${fin0.json?.data?.available_balance}`);
const avail = fin0.json?.data?.available_balance ?? 0;
const wdAmount = Math.min(50, avail);
let wdRef = null;
if (wdAmount > 0) {
  const wd = await req("POST", "/api/v1/seller/finances/withdraw", sellerTok, { amount: wdAmount, method: "bKash" });
  if (wd.status === 200 || wd.status === 201) { wdRef = wd.json.data.withdrawal.reference; ok("withdrawal-created", `${wdRef} ৳${wdAmount} pending`); }
  else ok("withdrawal-created", `FAILED status=${wd.status} ${wd.text}`);
} else {
  ok("withdrawal-created", "SKIPPED — available balance 0");
}

// --- 7. Playwright renders --------------------------------------------------
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push("PAGEERROR: " + String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) errs.push("CONSOLE: " + m.text().slice(0, 200)); });
await page.goto(WEB + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.evaluate((t) => localStorage.setItem("nook-token", t), sellerTok);
await page.evaluate(() => { localStorage.removeItem("nook-market-seller-api-cache"); });

async function renderTab(tab, waitMs = 4500) {
  await page.goto(`${WEB}/commerce.html?view=seller&tab=${tab}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(waitMs);
  const text = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? document.body.innerText);
  return text;
}

// 7a. Notifications tab
let t = await renderTab("notifications");
ok("render-notifications", t.includes(order.order_number) && t.includes("New order") ? "PASS" : `order notification NOT visible; head: ${t.slice(0, 300).replace(/\n/g, " | ")}`);
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/w3-notifications.png" });

// 7b. Finances tab
t = await renderTab("finances");
const finChecks = {
  "Net revenue tile": t.includes("Net revenue"),
  "Refunded tile ৳100": t.includes("Refunded") && /Refunded[\s\S]{0,40}100/.test(t),
  "Withdrawn tile": t.includes("Withdrawn"),
  "Refunded column": t.includes("Refunded"),
  "withdrawal row": wdRef ? t.includes(wdRef) : "SKIPPED",
  "Cancel button": wdRef ? t.includes("Cancel") : "SKIPPED",
};
ok("render-finances", JSON.stringify(finChecks));
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/w3-finances.png" });

// 7c. Cancel the withdrawal via the UI button
if (wdRef) {
  const btn = await page.$(`button[data-do="seller-withdrawal-cancel"][data-value="${wdRef}"]`);
  if (btn) {
    await btn.click();
    await page.waitForTimeout(4000);
    const t2 = await page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
    const list = await req("GET", "/api/v1/seller/finances/withdrawals?per_page=100", sellerTok);
    const row = (list.json?.items ?? []).find((w) => w.reference === wdRef);
    ok("ui-cancel-withdrawal", row?.status === "cancelled" ? "PASS cancelled" : `status=${row?.status} renderHasCancelled=${t2.includes("Cancelled")}`);
  } else {
    ok("ui-cancel-withdrawal", "Cancel button NOT FOUND in DOM");
  }
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/w3-finances-after-cancel.png" });
}

// 7d. Coupons tab: create via UI with Select flag, check Used + Delete
t = await renderTab("promotions&sub=coupons");
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/w3-coupons-before.png" });
const createBtn = await page.$(`button[data-do="seller-coupon-new"]`);
if (createBtn) {
  await createBtn.click();
  await page.waitForTimeout(800);
  const dialog = await page.$("dialog[open]");
  if (dialog) {
    await page.fill('dialog[open] input[name="code"]', "W3SELECT");
    await page.selectOption('dialog[open] select[name="kind"]', "percent");
    await page.fill('dialog[open] input[name="percent"]', "10");
    await page.fill('dialog[open] input[name="minimum"]', "0");
    const selBox = await page.$('dialog[open] input[name="isSelect"]');
    const hasSelect = !!selBox;
    if (selBox) await selBox.check();
    await page.click('dialog[open] button.solid');
    await page.waitForTimeout(4000);
    ok("coupon-form-select-flag", hasSelect ? "PASS checkbox present + checked" : "Select checkbox NOT FOUND");
    const coupons = await req("GET", "/api/v1/seller/coupons", sellerTok);
    const mine2 = (coupons.json?.data ?? []).find((c) => c.code === "W3SELECT");
    ok("coupon-created-is-select", mine2 ? `is_select=${mine2.is_select} used=${mine2.used}` : "W3SELECT NOT in API list");
    // Delete via UI
    const t3 = await renderTab("promotions&sub=coupons");
    ok("render-coupons-used-col", t3.includes("W3SELECT") && /Used[\s\S]{0,200}W3SELECT/.test(t3) ? "PASS row visible" : `row check: ${t3.slice(0, 400).replace(/\n/g, " | ")}`);
    const delBtn = await page.$(`button[data-do="seller-coupon-delete"]`);
    // Find the delete button in the W3SELECT row specifically
    const rowDel = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("table tr")];
      const row = rows.find((r) => r.innerText.includes("W3SELECT"));
      const b = row?.querySelector('button[data-do="seller-coupon-delete"]');
      if (b) { b.click(); return true; }
      return false;
    });
    await page.waitForTimeout(4000);
    const coupons2 = await req("GET", "/api/v1/seller/coupons", sellerTok);
    const gone = !(coupons2.json?.data ?? []).some((c) => c.code === "W3SELECT");
    ok("ui-delete-coupon", rowDel && gone ? "PASS hard-deleted (never used)" : `rowDel=${rowDel} gone=${gone}`);
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/w3-coupons-after-delete.png" });
  } else {
    ok("coupon-form-select-flag", "coupon dialog did NOT open");
  }
} else {
  ok("coupon-form-select-flag", "Create coupon button NOT FOUND");
}

ok("page-errors", errs.length === 0 ? "PASS none" : errs.slice(0, 5));
await browser.close();
fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log("WROTE " + OUT);
