// L24-C buyer flow: API setup + browser honesty checks + F1 cart re-verify + reorder + cleanup.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24c-buyer@nook.test";
const PW = "L24cTest!99";
const CHEAP = "e22e72b3-a13d-49f4-ba3f-3ab1199fd56f"; // Gentle Shampoo Pump Bottles 350
const SPYKAR = "00a854be-6820-46db-b84c-54d3145599dd";
const SPYKAR_M = "d2b2a94e-dc9d-4ecf-9e50-41d07c98301d";
const out = {};
async function api(path, { method = "GET", token, body } = {}) {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, j };
}
// --- setup via real API ---
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24C Buyer", email: EMAIL, password: PW, phone: "01700000001" } });
console.log("register:", reg.status, JSON.stringify(reg.j).slice(0, 200));
const token = reg.j?.token || reg.j?.data?.token;
out.register = { status: reg.status };
if (!token) { console.log("NO TOKEN — abort"); fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-buyer.json", JSON.stringify(out, null, 2)); process.exit(1); }
const addr = await api("/api/v1/addresses", { method: "POST", token, body: { recipient: "L24C Buyer", phone: "01700000001", address: "House 12, Road 5, Dhanmondi", city: "Dhaka", is_default: true } });
console.log("address:", addr.status, JSON.stringify(addr.j).slice(0, 300));
out.address = { status: addr.status, j: addr.j };
const addrId = addr.j?.id || addr.j?.data?.id;
// cheap-only cart preview (sub-1500 shipping honesty)
await api("/api/v1/cart", { method: "DELETE", token });
const addCheap = await api("/api/v1/cart", { method: "POST", token, body: { product_id: CHEAP, quantity: 1 } });
console.log("addCheap:", addCheap.status, JSON.stringify(addCheap.j).slice(0, 200));
const prevCheap = await api("/api/v1/checkout/preview", { method: "POST", token, body: { address_id: addrId, city: "Dhaka", shipping_method: "standard", payment_method: "cod" } });
console.log("previewCheap(350):", JSON.stringify(prevCheap.j).slice(0, 400));
out.previewCheap = prevCheap.j;
// add Spykar M (2699) -> over 1500, preview again + coupon validate
await api("/api/v1/cart", { method: "POST", token, body: { product_id: SPYKAR, variant_id: SPYKAR_M, quantity: 1 } });
const prevBig = await api("/api/v1/checkout/preview", { method: "POST", token, body: { address_id: addrId, city: "Dhaka", shipping_method: "standard", payment_method: "cod" } });
console.log("previewBig(350+2699):", JSON.stringify(prevBig.j).slice(0, 400));
out.previewBig = prevBig.j;
const prevCoupon = await api("/api/v1/checkout/preview", { method: "POST", token, body: { address_id: addrId, city: "Dhaka", shipping_method: "standard", payment_method: "cod", coupon_codes: ["NOOKBF370"] } });
console.log("previewCoupon NOOKBF370:", JSON.stringify(prevCoupon.j).slice(0, 400));
out.previewCoupon = prevCoupon.j;
// place order (both items) via API checkout
const co = await api("/api/v1/checkout", { method: "POST", token, body: { address_id: addrId, phone: "01700000001", city: "Dhaka", shipping_method: "standard", payment_method: "cod", coupon_codes: ["NOOKBF370"] } });
console.log("checkout:", co.status, JSON.stringify(co.j).slice(0, 400));
out.checkout = { status: co.status, j: co.j };
const orderId = co.j?.orders?.[0]?.id || co.j?.data?.orders?.[0]?.id || co.j?.order?.id;
const orderNum = co.j?.orders?.[0]?.order_number || co.j?.data?.orders?.[0]?.order_number;
console.log("orderId:", orderId, "num:", orderNum);
// --- browser checks ---
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript((t) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-token", t); }, token);
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
// PDP honesty: review heading vs rendered cards, Q&A, bundle rail
await page.goto(B + `/commerce.html?view=product&id=${SPYKAR}`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const pdp = await page.evaluate(() => {
  const txt = document.querySelector("#suite-main")?.innerText || "";
  const find = (re) => (txt.match(re) || [null])[0];
  return {
    reviewsHeading: find(/Customer Reviews \(\d+\)/),
    reviewCards: [...document.querySelectorAll("#suite-main article, #suite-main .review")].length,
    reviewNames: [...document.querySelectorAll("#suite-main")].length,
    qaHeading: find(/Questions & Answers.*/),
    bundle: (txt.match(/Frequently bought together[^\n]*/i) || [null])[0],
    bundleRail: (txt.match(/Bundle[^\n]*/i) || [null])[0],
    shipNote: (txt.match(/Free shipping[^\n]*/i) || [null])[0],
    priceShown: find(/৳[\d,]+/),
    eva: txt.includes("Eva"),
  };
});
console.log("PDP:", JSON.stringify(pdp));
out.pdp = pdp;
await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-pdp-reviews.png" });
// count rendered review bodies
const revCount = await page.evaluate(() => {
  const main = document.querySelector("#suite-main");
  const heads = [...main.querySelectorAll("h2,h3")].map((h) => h.textContent.trim());
  return { heads: heads.filter((h) => /Review|Question|Bundle|Frequently/i.test(h)), bodyHasF4: main.innerText.includes("F4 review") };
});
console.log("PDP heads:", JSON.stringify(revCount));
out.pdpHeads = revCount;
// Recently viewed: PDP visited, now home rail
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const recent = await page.evaluate(() => { const t = document.body.innerText; return { hasRail: /Recently viewed/i.test(t), hasSpykar: t.includes("Spykar Men Stripes") }; });
console.log("recentlyViewed home:", JSON.stringify(recent));
out.recentlyViewed = recent;
// F1 cart re-verify: hover first card, click .card-cart, check cart + URL
await page.waitForTimeout(1000);
const cartBefore = await api("/api/v1/cart", { token });
const beforeCount = cartBefore.j?.item_count ?? cartBefore.j?.data?.item_count ?? "?";
const card = await page.$(".product-card");
if (card) {
  await card.hover();
  await page.waitForTimeout(600);
  const btn = await page.$(".product-card .card-cart");
  const box = btn ? await btn.boundingBox() : null;
  let hit = null;
  if (box) hit = await page.evaluate(({ x, y }) => { const el = document.elementFromPoint(x, y); return el ? (el.className?.toString() || el.tagName) : null; }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  if (btn) await btn.click();
  await page.waitForTimeout(2500);
  const urlAfter = page.url();
  const cartAfter = await api("/api/v1/cart", { token });
  const afterCount = cartAfter.j?.item_count ?? cartAfter.j?.data?.item_count ?? "?";
  console.log(`F1 cart: before=${beforeCount} after=${afterCount} url=${urlAfter} centreHit=${hit}`);
  out.f1cart = { beforeCount, afterCount, urlAfter, centreHit: hit };
  await api("/api/v1/cart", { method: "DELETE", token });
}
// Coupons wallet (account view)
await page.goto(B + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const acct = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText || "";
  return { coupons: (t.match(/NOOKBF\d+[^\n]*/g) || []), expiry: (t.match(/Valid until[^\n]*/g) || []), tabs: [...document.querySelectorAll("#suite-main button, #suite-main a")].map((b) => b.textContent.trim()).filter((x) => /Coupon|Coin|Notif|Wishlist|Setting|Follow|Address/i.test(x)).slice(0, 12) };
});
console.log("account coupons:", JSON.stringify(acct));
out.accountCoupons = acct;
// click Coupons tab if present
const coupBtn = await page.$('#suite-main button:has-text("Coupons")');
if (coupBtn) { await coupBtn.click(); await page.waitForTimeout(3000); const ct = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText || "").match(/NOOKBF\d+[^\n]*/g)); console.log("coupons tab:", JSON.stringify(ct)); out.couponsTab = ct; }
// Reorder via UI (orders page)
if (orderId) {
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const ordTxt = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText || "").slice(0, 300).replace(/\n+/g, " | "));
  console.log("orders page:", ordTxt);
  out.ordersPage = ordTxt;
  const reBtn = await page.$('#suite-main button:has-text("Reorder")');
  if (reBtn) { await reBtn.click(); await page.waitForTimeout(3000); const c = await api("/api/v1/cart", { token }); console.log("reorder cart:", JSON.stringify(c.j).slice(0, 300)); out.reorder = c.j; await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-reorder.png" }); }
  else { out.reorder = "NO REORDER BUTTON FOUND"; console.log("reorder: NO BUTTON"); }
}
// Eva on help page (signed in)
await page.goto(B + "/commerce.html?view=help", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
const eva = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; return { hasEva: /Eva/i.test(t), snippet: (t.match(/Eva[^\n]*/i) || [null])[0], autoLabel: /Automated help/i.test(t) }; });
console.log("eva:", JSON.stringify(eva));
out.eva = eva;
// app banner honesty (home footer)
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3500);
const app = await page.evaluate(() => { const t = document.body.innerText; const m = t.match(/Nook has no published app[^\n]*/i); return { appNote: m ? m[0] : null, hasAppStoreLink: !!document.querySelector('a[href*="play.google.com"], a[href*="apps.apple.com"]') }; });
console.log("appBanner:", JSON.stringify(app));
out.appBanner = app;
out.pageErrors = errs;
await ctx.close();
// Diagnosis via demo seller (separate context, dialog demo login)
{
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx2.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const p2 = await ctx2.newPage();
  const e2 = [];
  p2.on("pageerror", (e) => e2.push(String(e).split("\n")[0].slice(0, 160)));
  await p2.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await p2.waitForTimeout(3500);
  const demo = await p2.$('dialog[open] [data-demo-login-btn]');
  console.log("demo button:", !!demo);
  if (demo) {
    await demo.click();
    await p2.waitForTimeout(5000);
    await p2.goto(B + "/commerce.html?view=seller&tab=diagnosis", { waitUntil: "domcontentloaded" });
    await p2.waitForTimeout(5000);
    const diag = await p2.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; return { totals: (t.match(/Needs work \d+ · Fair \d+ · Good \d+ · Total \d+/i) || [t.slice(0, 200)])[0] }; });
    console.log("diagnosis:", JSON.stringify(diag));
    out.diagnosis = diag;
    out.demoErrors = e2;
  }
  await ctx2.close();
}
await browser.close();
// --- cleanup: delete test buyer via real API ---
const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
console.log("delete buyer:", del.status, JSON.stringify(del.j).slice(0, 300));
out.cleanup = { status: del.status, j: del.j };
const relog = await api("/api/v1/auth/login", { method: "POST", body: { email: EMAIL, password: PW } });
console.log("relogin after delete (expect 401):", relog.status);
out.cleanup.reloginStatus = relog.status;
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-buyer.json", JSON.stringify(out, null, 2));
console.log("BUYER DONE");
