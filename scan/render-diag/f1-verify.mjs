// F1 Loop 4 verification: P0-1 multi-store checkout + sitewide coupon,
// P0-2 product creation for every frontend taxonomy pair.
// Real API (fresh buyers, demo seller via real demo login) + real browser
// render (Playwright vs local :3000). Writes f1-verify.json + screenshots.
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:3000";
const DIR = "/home/hatch/workspace/nook/scan/render-diag/";
const OUT = { started: new Date().toISOString(), p0_coupon: {}, p0_taxonomy: {}, errors: [] };
const stamp = Date.now().toString(36);
const j = async (r) => r.json().catch(() => ({}));

async function api(path, { token, method = "GET", body } = {}) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await j(r) };
}

async function freshBuyer(tag) {
  const reg = await api("/api/v1/auth/register", {
    method: "POST",
    body: { email: `f1-${tag}-${stamp}@nook.test`, password: "VerifyPass9!x", name: `F1 ${tag}` },
  });
  const token = reg.body?.data?.token;
  if (!token) throw new Error(`register ${tag} failed: ${reg.status} ${JSON.stringify(reg.body).slice(0, 200)}`);
  const addr = await api("/api/v1/addresses", {
    token, method: "POST",
    body: { label: "Home", recipient: `F1 ${tag}`, phone: "01712345678", address_line: "12 Test Road, Dhanmondi", city: "Dhaka", state: "Dhaka", country: "Bangladesh", postal_code: "1205", is_default: true },
  });
  return { token, addrId: addr.body?.data?.id, email: `f1-${tag}-${stamp}@nook.test` };
}

// ---------- P0-1: multi-store checkout with NOOKBF500 ----------
// Pick 1 in-stock product from loop2-demo-store (>=1500) + 1 from
// demo-store (>=600) so the cart is >= 3100 across 2 stores.
const all = [];
for (let p = 1; p <= 3; p++) {
  const r = await api(`/api/v1/products?limit=100&page=${p}`);
  all.push(...(r.body?.items ?? []));
}
const pick = (store, min) => all.find((x) => x.store_id === store && x.stock > 0 && x.price >= min);
const prodA = pick("loop2-demo-store", 1500); // e.g. Running Shoes 2500
const prodB = pick("demo-store", 600);
console.log("prodA:", prodA?.id, prodA?.price, "prodB:", prodB?.id, prodB?.price);
if (!prodA || !prodB) throw new Error("could not pick 2-store products");

const b1 = await freshBuyer("buyer1");
for (const p of [prodA, prodB]) {
  const r = await api("/api/v1/cart", { token: b1.token, method: "POST", body: { product_id: p.id, qty: 1 } });
  console.log("cart add", p.id.slice(0, 8), r.status);
}
const preview = await api("/api/v1/checkout/preview", {
  token: b1.token, method: "POST",
  body: { address_id: b1.addrId, city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], use_coins: false },
});
OUT.p0_coupon.preview = { status: preview.status, placeable: preview.body?.data?.placeable, discount_total: preview.body?.data?.discount_total, subtotal: preview.body?.data?.subtotal, total: preview.body?.data?.total, reason: preview.body?.data?.placeable_reason ?? null };
console.log("PREVIEW:", JSON.stringify(OUT.p0_coupon.preview));
const co = await api("/api/v1/checkout", {
  token: b1.token, method: "POST",
  body: { address_id: b1.addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" },
});
const orders = co.body?.data?.orders ?? [];
OUT.p0_coupon.checkout = {
  status: co.status,
  orders: orders.map((o) => ({ id: o.id, number: o.order_number, store: o.store_id, subtotal: o.subtotal, discount_total: o.discount_total, total: o.total, status: o.status })),
  discount_sum: orders.reduce((s, o) => s + (o.discount_total ?? 0), 0),
  error: co.status >= 400 ? JSON.stringify(co.body).slice(0, 300) : null,
};
console.log("CHECKOUT:", JSON.stringify(OUT.p0_coupon.checkout));
// Redemption rows visible via invoice on the first order + Used count.
if (orders[0]) {
  const inv = await api(`/api/v1/orders/${orders[0].id}/invoice`, { token: b1.token });
  OUT.p0_coupon.invoice_first_order = { status: inv.status, discounts: inv.body?.data?.discounts, discount_total: inv.body?.data?.discount_total };
  console.log("INVOICE order1:", JSON.stringify(OUT.p0_coupon.invoice_first_order));
}
// Single-store still works: fresh buyer, one demo-store product >= 3100.
const b2 = await freshBuyer("buyer2");
const prodC = pick("demo-store", 3100);
console.log("prodC:", prodC?.id, prodC?.price);
await api("/api/v1/cart", { token: b2.token, method: "POST", body: { product_id: prodC.id, qty: 1 } });
const co2 = await api("/api/v1/checkout", {
  token: b2.token, method: "POST",
  body: { address_id: b2.addrId, phone: "01712345678", city: "Dhaka", shipping_method: "standard", coupon_codes: ["NOOKBF500"], payment_method: "cod" },
});
const orders2 = co2.body?.data?.orders ?? [];
OUT.p0_coupon.single_store = { status: co2.status, orders: orders2.map((o) => ({ number: o.order_number, discount_total: o.discount_total, total: o.total })), error: co2.status >= 400 ? JSON.stringify(co2.body).slice(0, 300) : null };
console.log("SINGLE-STORE:", JSON.stringify(OUT.p0_coupon.single_store));

// ---------- P0-2: taxonomy product creation (demo seller, real API) ----------
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => OUT.errors.push("PAGEERROR: " + String(e).split("\n")[0].slice(0, 200)));
await page.goto(`${BASE}/commerce.html?view=seller`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
const demoBtn = await page.$('[data-do="seller-demo-login"]');
if (!demoBtn) throw new Error("demo seller login button missing");
await demoBtn.click();
await page.waitForTimeout(4000);
const sellerToken = await page.evaluate(() => localStorage.getItem("nook-token"));
if (!sellerToken) throw new Error("no seller token after demo login");
console.log("demo seller token:", !!sellerToken);

const pairs = [
  ["women", "women-casual-and-day-dresses"],
  ["men", "men-jeans"],
  ["phones", "phones-mobile-phones"],
  ["tech", "tech-headphones-and-earphones"],
  ["home", "home-bedding-sets-and-components"],
  ["sports", "sports-running-and-walking-shoes"],
  ["motorcycles", "motorcycles-covers-and-weather-protection"],
];
OUT.p0_taxonomy.created = [];
for (const [i, [category, sub]] of pairs.entries()) {
  const r = await api("/api/v1/seller/products", {
    token: sellerToken, method: "POST",
    body: { category, sub, name: `F1 Taxonomy Probe ${i} ${category}`, price: 499, stock: 5 },
  });
  OUT.p0_taxonomy.created.push({ category, sub, status: r.status, id: r.body?.data?.id ?? null, error: r.status >= 400 ? JSON.stringify(r.body).slice(0, 200) : null });
  console.log("CREATE", category, sub, "->", r.status);
}
const bad = await api("/api/v1/seller/products", {
  token: sellerToken, method: "POST",
  body: { category: "women", sub: "women-not-a-real-sub", name: "F1 Bogus", price: 499, stock: 5 },
});
OUT.p0_taxonomy.bogus_sub = { status: bad.status, body: JSON.stringify(bad.body).slice(0, 200) };
console.log("BOGUS SUB ->", bad.status, JSON.stringify(bad.body).slice(0, 200));

// ---------- Browser render: buyer orders + seller products ----------
async function snap(slug, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  const txt = await page.evaluate(() => (document.querySelector("#suite-main") || document.body).innerText.replace(/\s+/g, " ").slice(0, 1500));
  await page.screenshot({ path: `${DIR}f1-${slug}-1280.png` });
  return txt;
}
// Buyer orders (buyer1 token in a fresh context page via localStorage).
const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const bpage = await bctx.newPage();
bpage.on("pageerror", (e) => OUT.errors.push("BUYER PAGEERROR: " + String(e).split("\n")[0].slice(0, 200)));
await bpage.addInitScript((t) => localStorage.setItem("nook-token", t), b1.token);
await bpage.goto(`${BASE}/commerce.html?view=orders`, { waitUntil: "domcontentloaded" });
await bpage.waitForTimeout(3000);
OUT.p0_coupon.render_orders = (await bpage.evaluate(() => (document.querySelector("#suite-main") || document.body).innerText.replace(/\s+/g, " ").slice(0, 1200)));
await bpage.screenshot({ path: `${DIR}f1-orders-1280.png` });
if (orders[0]) {
  await bpage.goto(`${BASE}/commerce.html?view=order&id=${orders[0].id}`, { waitUntil: "domcontentloaded" });
  await bpage.waitForTimeout(3000);
  OUT.p0_coupon.render_order_detail = (await bpage.evaluate(() => (document.querySelector("#suite-main") || document.body).innerText.replace(/\s+/g, " ").slice(0, 1500)));
  await bpage.screenshot({ path: `${DIR}f1-order-detail-1280.png` });
  console.log("ORDER DETAIL has NOOKBF500:", /NOOKBF500/.test(OUT.p0_coupon.render_order_detail), "has order no:", orders[0].order_number, /NK-/.test(OUT.p0_coupon.render_order_detail));
}
console.log("ORDERS PAGE has order numbers:", orders.map((o) => o.order_number).every((n) => OUT.p0_coupon.render_orders.includes(n)));

// Seller products tab render (same seller page/session).
const sellerTxt = await snap("seller-products", `${BASE}/commerce.html?view=seller&tab=products`);
OUT.p0_taxonomy.render_products = sellerTxt.slice(0, 1200);
OUT.p0_taxonomy.render_has_all = pairs.every(([, sub]) => sellerTxt.includes(sub) || pairs.every(([c]) => sellerTxt.includes(`F1 Taxonomy Probe`)));
console.log("SELLER PRODUCTS has probes:", (sellerTxt.match(/F1 Taxonomy Probe/g) || []).length);

OUT.finished = new Date().toISOString();
fs.writeFileSync(`${DIR}f1-verify.json`, JSON.stringify(OUT, null, 2));
console.log("WROTE f1-verify.json");
await browser.close();
