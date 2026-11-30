// G1 Loop 5 verification: P1 per-order coupon invoice lines (order_coupons,
// migration 019) + P1 low-stock count agreement (58 everywhere, out 19).
// Real API (fresh buyers, demo seller) + real Chromium render vs local :3000.
// Writes g1-verify.json + screenshots.
import { chromium } from "playwright-core";
import fs from "node:fs";

const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const OUT = { started: new Date().toISOString(), item1_coupon_invoice: {}, item2_low_stock: {}, errors: [] };
const stamp = Date.now().toString(36);
const j = async (r) => r.json().catch(() => ({}));
const ok = (name, pass, detail) => {
  console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`);
  return pass;
};

async function api(path, { token, method = "GET", body, base = B } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await j(r) };
}

async function freshBuyer(tag) {
  const reg = await api("/api/v1/auth/register", {
    method: "POST",
    body: { email: `g1-${tag}-${stamp}@nook.test`, password: "VerifyPass9!x", name: `G1 ${tag}` },
  });
  const token = reg.body?.data?.token;
  if (!token) throw new Error(`register ${tag} failed: ${reg.status} ${JSON.stringify(reg.body).slice(0, 200)}`);
  const addr = await api("/api/v1/addresses", {
    token, method: "POST",
    body: { label: "Home", recipient: `G1 ${tag}`, phone: "01712345678", address_line: "12 Test Road, Dhanmondi", city: "Dhaka", state: "Dhaka", country: "Bangladesh", postal_code: "1205", is_default: true },
  });
  return { token, addrId: addr.body?.data?.id };
}

// ---------- ITEM 1: 2-store checkout with NOOKBF500 ----------
// Pick 1 in-stock product from loop2-demo-store (>=1500) + 1 from demo-store (>=600).
const all = [];
for (let p = 1; p <= 3; p++) {
  const r = await api(`/api/v1/products?limit=100&page=${p}`);
  all.push(...(r.body?.items ?? []));
}
const pick = (store, min) => all.find((x) => x.store_id === store && x.stock > 0 && x.price >= min);
const prodA = pick("loop2-demo-store", 1500);
const prodB = pick("demo-store", 600);
console.log("prodA:", prodA?.id, prodA?.price, "prodB:", prodB?.id, prodB?.price);
if (!prodA || !prodB) throw new Error("could not pick 2-store products");

const b1 = await freshBuyer("buyer1");
for (const p of [prodA, prodB]) {
  await api("/api/v1/cart", { token: b1.token, method: "POST", body: { product_id: p.id, qty: 1 } });
}
const preview = await api("/api/v1/checkout/preview", {
  token: b1.token, method: "POST",
  body: { address_id: b1.addrId, city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], use_coins: false },
});
OUT.item1_coupon_invoice.preview = { status: preview.status, placeable: preview.body?.data?.placeable, discount_total: preview.body?.data?.discount_total, subtotal: preview.body?.data?.subtotal };
console.log("PREVIEW:", JSON.stringify(OUT.item1_coupon_invoice.preview));

const co = await api("/api/v1/checkout", {
  token: b1.token, method: "POST",
  body: { address_id: b1.addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" },
});
const orders = co.body?.data?.orders ?? [];
OUT.item1_coupon_invoice.checkout = {
  status: co.status,
  orders: orders.map((o) => ({ id: o.id, number: o.order_number, store: o.store_id, discount_total: o.discount_total, total: o.total })),
  discount_sum: orders.reduce((s, o) => s + (o.discount_total ?? 0), 0),
  error: co.status >= 400 ? JSON.stringify(co.body).slice(0, 300) : null,
};
console.log("CHECKOUT:", JSON.stringify(OUT.item1_coupon_invoice.checkout));

// Invoice API for BOTH orders.
OUT.item1_coupon_invoice.invoices = [];
for (const o of orders) {
  const inv = await api(`/api/v1/orders/${o.id}/invoice`, { token: b1.token });
  const rec = { number: o.order_number, status: inv.status, discounts: inv.body?.data?.discounts, discount_total: inv.body?.data?.discount_total, total: inv.body?.data?.total };
  OUT.item1_coupon_invoice.invoices.push(rec);
  console.log("INVOICE", o.order_number, JSON.stringify(rec));
}
const invOk = orders.length === 2
  && OUT.item1_coupon_invoice.invoices.every((inv, i) => inv.discounts?.length === 1 && inv.discounts[0].code === "NOOKBF500" && inv.discounts[0].amount === orders[i].discount_total)
  && OUT.item1_coupon_invoice.checkout.discount_sum === 500;
ok("ITEM1 API: both orders' invoices show their NOOKBF500 line, amounts == discount_total, sum 500", invOk, JSON.stringify(OUT.item1_coupon_invoice.invoices));

// Single-store checkout unchanged: fresh buyer, one demo-store product >= 3100.
const prodC = all.find((x) => x.store_id === "demo-store" && x.stock > 0 && x.price >= 3100);
let singleOk = false;
if (prodC) {
  const b2 = await freshBuyer("buyer2");
  await api("/api/v1/cart", { token: b2.token, method: "POST", body: { product_id: prodC.id, qty: 1 } });
  const co2 = await api("/api/v1/checkout", {
    token: b2.token, method: "POST",
    body: { address_id: b2.addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" },
  });
  const o2 = co2.body?.data?.orders ?? [];
  let inv2 = null;
  if (o2[0]) {
    const r = await api(`/api/v1/orders/${o2[0].id}/invoice`, { token: b2.token });
    inv2 = { discounts: r.body?.data?.discounts, discount_total: r.body?.data?.discount_total };
  }
  OUT.item1_coupon_invoice.single_store = { status: co2.status, orders: o2.length, discount_total: o2[0]?.discount_total, invoice: inv2 };
  singleOk = co2.status === 200 && o2.length === 1 && o2[0].discount_total === 500 && inv2?.discounts?.length === 1 && inv2.discounts[0].amount === 500;
  console.log("SINGLE-STORE:", JSON.stringify(OUT.item1_coupon_invoice.single_store));
} else {
  OUT.item1_coupon_invoice.single_store = { skipped: "no demo-store product >= 3100 in first 300" };
  console.log("SINGLE-STORE: skipped, no product >= 3100");
}
ok("ITEM1 API: single-store checkout unchanged (1 order, invoice −500)", singleOk, JSON.stringify(OUT.item1_coupon_invoice.single_store));

// 2nd checkout with the same code still 400s.
await api("/api/v1/cart", { token: b1.token, method: "POST", body: { product_id: prodA.id, qty: 1 } });
await api("/api/v1/cart", { token: b1.token, method: "POST", body: { product_id: prodB.id, qty: 1 } });
const co3 = await api("/api/v1/checkout", {
  token: b1.token, method: "POST",
  body: { address_id: b1.addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" },
});
OUT.item1_coupon_invoice.second_checkout = { status: co3.status, body: JSON.stringify(co3.body).slice(0, 200) };
ok("ITEM1 API: 2nd checkout with NOOKBF500 still 400s", co3.status === 400, JSON.stringify(OUT.item1_coupon_invoice.second_checkout));

// ---------- ITEM 2: low-stock counts via API (demo seller) ----------
const sLogin = await api("/api/v1/auth/login", {
  method: "POST", base: API,
  body: { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" },
});
const sToken = sLogin.body?.data?.token;
if (!sToken) throw new Error(`demo seller login failed: ${sLogin.status} ${JSON.stringify(sLogin.body).slice(0, 200)}`);
const dash = await api("/api/v1/seller/dashboard", { token: sToken, base: API });
const prods = await api("/api/v1/seller/products?per_page=1", { token: sToken, base: API });
const invLow = await api("/api/v1/seller/inventory?low_stock_only=true&per_page=1", { token: sToken, base: API });
const invOut = await api("/api/v1/seller/inventory?out_of_stock_only=true&per_page=1", { token: sToken, base: API });
OUT.item2_low_stock.api = {
  dashboard_low_stock_count: dash.body?.data?.low_stock_count,
  products_chip_low: prods.body?.counts?.low_stock,
  products_chip_out: prods.body?.counts?.out_of_stock,
  inventory_low_total: invLow.body?.total,
  inventory_out_total: invOut.body?.total,
};
console.log("LOW-STOCK API:", JSON.stringify(OUT.item2_low_stock.api));
const apiAgree = OUT.item2_low_stock.api.dashboard_low_stock_count === 58
  && OUT.item2_low_stock.api.products_chip_low === 58
  && OUT.item2_low_stock.api.inventory_low_total === 58
  && OUT.item2_low_stock.api.products_chip_out === 19
  && OUT.item2_low_stock.api.inventory_out_total === 19;
ok("ITEM2 API: dashboard == chip == inventory-low == 58, out == 19", apiAgree, JSON.stringify(OUT.item2_low_stock.api));

// ---------- BROWSER RENDER ----------
// (a) 2nd order's invoice panel in the browser must show the coupon line.
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const pageErrors = [];
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e).split("\n")[0].slice(0, 200)));
  await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), b1.token);
  const second = orders[1];
  if (second) {
    await page.goto(`${B}/commerce.html?view=order&id=${second.id}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const btn = await page.$("[data-do='invoice-download'], button:has-text('Invoice')");
    const popupPromise = ctx.waitForEvent("page", { timeout: 5000 }).catch(() => null);
    if (btn) await btn.click();
    const popup = await popupPromise;
    const target = popup || page;
    await target.waitForTimeout(2000);
    const txt = await target.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    OUT.item1_coupon_invoice.browser_invoice_2nd_order = {
      popup: !!popup,
      has_coupon: /NOOKBF500/.test(txt),
      has_amount: new RegExp(String(second.discount_total)).test(txt),
      snippet: txt.slice(0, 600),
    };
    console.log("BROWSER INVOICE 2nd order:", JSON.stringify(OUT.item1_coupon_invoice.browser_invoice_2nd_order));
    await target.screenshot({ path: `${DIR}g1-invoice-2nd-order-1280.png` });
    ok("ITEM1 BROWSER: 2nd order invoice panel shows NOOKBF500 + its share", /NOOKBF500/.test(txt) && new RegExp(String(second.discount_total)).test(txt), txt.slice(0, 300));
  }
  await ctx.close();
}
// (b) Seller Center: Products chip, Inventory filter=low, Overview alert.
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push("seller: " + String(e).split("\n")[0].slice(0, 200)));
  await ctx.addInitScript((t) => localStorage.setItem("nook-token", t), sToken);
  const mainText = () => page.evaluate(() => document.querySelector("#suite-main")?.innerText ?? "");
  await page.goto(`${B}/commerce.html?view=seller&tab=products`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  let t = await mainText();
  const chip = (t.match(/Low stock: (\d+)/) ?? [])[1] ?? null;
  const chipOut = (t.match(/Out of stock: (\d+)/) ?? [])[1] ?? null;
  await page.screenshot({ path: `${DIR}g1-products-chip-1280.png` });
  await page.goto(`${B}/commerce.html?view=seller&tab=inventory&filter=low`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  t = await mainText();
  const invTotal = await page.evaluate(() => {
    const m = (document.querySelector("#suite-main")?.innerText ?? "").match(/(\d+) products?/);
    return m ? Number(m[1]) : null;
  });
  await page.screenshot({ path: `${DIR}g1-inventory-low-1280.png` });
  await page.goto(`${B}/commerce.html?view=seller&tab=overview`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  t = await mainText();
  const ov = (t.match(/(\d+) products? low on stock/) ?? [])[1] ?? null;
  await page.screenshot({ path: `${DIR}g1-overview-1280.png` });
  OUT.item2_low_stock.browser = { products_chip_low: chip ? Number(chip) : null, products_chip_out: chipOut ? Number(chipOut) : null, inventory_low_total: invTotal, overview_alert: ov ? Number(ov) : null };
  console.log("LOW-STOCK BROWSER:", JSON.stringify(OUT.item2_low_stock.browser));
  const browserAgree = OUT.item2_low_stock.browser.products_chip_low === 58
    && OUT.item2_low_stock.browser.inventory_low_total === 58
    && OUT.item2_low_stock.browser.overview_alert === 58
    && OUT.item2_low_stock.browser.products_chip_out === 19;
  ok("ITEM2 BROWSER: chip == inventory-low == overview == 58, out == 19", browserAgree, JSON.stringify(OUT.item2_low_stock.browser));
  await ctx.close();
}
OUT.errors = pageErrors;
console.log("PAGE ERRORS:", JSON.stringify(pageErrors));
fs.writeFileSync(`${DIR}g1-verify.json`, JSON.stringify(OUT, null, 2));
await browser.close();
console.log("WROTE g1-verify.json");
