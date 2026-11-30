// L24-C follow-ups: correct-address order + reorder, coupons wallet, PDP reviews/bundle deep, seller dialog, footer BN, counts.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24c-buyer2@nook.test";
const PW = "L24cTest!99";
const CHEAP = "e22e72b3-a13d-49f4-ba3f-3ab1199fd56f";
const SPYKAR = "00a854be-6820-46db-b84c-54d3145599dd";
const SPYKAR_M = "d2b2a94e-dc9d-4ecf-9e50-41d07c98301d";
const out = {};
async function api(path, { method = "GET", token, body, headers } = {}) {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, j };
}
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24C Buyer2", email: EMAIL, password: PW, phone: "01700000002" } });
const token = reg.j?.data?.token;
console.log("register:", reg.status, "token:", !!token);
const addr = await api("/api/v1/addresses", { method: "POST", token, body: { recipient: "L24C Buyer2", phone: "01700000002", address_line: "House 12, Road 5, Dhanmondi", city: "Dhaka", is_default: true } });
console.log("address:", addr.status, JSON.stringify(addr.j).slice(0, 200));
const addrId = addr.j?.data?.id || addr.j?.id;
await api("/api/v1/cart", { method: "POST", token, body: { product_id: CHEAP, quantity: 1 } });
await api("/api/v1/cart", { method: "POST", token, body: { product_id: SPYKAR, variant_id: SPYKAR_M, quantity: 1 } });
const co = await api("/api/v1/checkout", { method: "POST", token, headers: { "Idempotency-Key": crypto.randomUUID() }, body: { address_id: addrId, phone: "01700000002", city: "Dhaka", shipping_method: "standard", payment_method: "cod", coupon_codes: ["NOOKBF370"] } });
console.log("checkout:", co.status, JSON.stringify(co.j).slice(0, 400));
out.checkout = { status: co.status, j: co.j };
const orderNum = co.j?.data?.orders?.[0]?.order_number || co.j?.orders?.[0]?.order_number;
console.log("orderNum:", orderNum);

const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// --- PDP deep probe (logged in as buyer2) ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-token", t); }, token);
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await page.goto(B + `/commerce.html?view=product&id=${SPYKAR}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  // scroll through page to trigger lazy sections
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 150)); } window.scrollTo(0, 0); });
  await page.waitForTimeout(1500);
  const pdp = await page.evaluate(() => {
    const main = document.querySelector("#suite-main");
    const txt = main?.innerText || "";
    const sec = (re) => { const i = txt.search(re); return i >= 0 ? txt.slice(i, i + 600).replace(/\n+/g, " | ") : null; };
    return {
      reviewsSection: sec(/Customer Reviews/),
      qaSection: sec(/Questions & Answers/),
      bundleSection: sec(/Frequently bought together/),
      f4present: txt.includes("F4 review"),
      reviewCountShown: (txt.match(/Customer Reviews \((\d+)\)/) || [])[1] || null,
      qaCount: (txt.match(/Questions & Answers[^\n]*/) || [null])[0],
    };
  });
  console.log("PDP deep:", JSON.stringify(pdp, null, 1));
  out.pdpDeep = pdp;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-pdp-reviews2.png", fullPage: false });
  // coupons wallet: account -> click "My Coupons" link
  await page.goto(B + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const link = await page.$('#suite-main a:has-text("My Coupons"), #suite-main button:has-text("My Coupons")');
  console.log("coupons link found:", !!link);
  if (link) { await link.click(); await page.waitForTimeout(3500); }
  const wallet = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; return { codes: [...t.matchAll(/NOOKBF\d+/g)].map((m) => m[0]), validUntil: [...t.matchAll(/Valid until[^\n]*/g)].map((m) => m[0]), slice: t.slice(0, 900).replace(/\n+/g, " | ") }; });
  console.log("wallet:", JSON.stringify(wallet));
  out.wallet = wallet;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-coupons-wallet.png" });
  // reorder from orders page
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const ordTxt = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText || "").slice(0, 400).replace(/\n+/g, " | "));
  console.log("orders:", ordTxt);
  out.ordersPage = ordTxt;
  const reBtn = await page.$('#suite-main button:has-text("Reorder")');
  console.log("reorder btn:", !!reBtn);
  if (reBtn) {
    await api("/api/v1/cart", { method: "DELETE", token });
    await reBtn.click(); await page.waitForTimeout(3000);
    const c = await api("/api/v1/cart", { token });
    console.log("reorder cart:", JSON.stringify(c.j).slice(0, 300));
    out.reorder = c.j;
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-reorder2.png" });
  }
  out.pageErrors = errs;
  await ctx.close();
}
// --- counts probe (logged out) ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  for (const [name, url, re] of [
    ["home", "/", /1[–-]18 of [\d,]+/],
    ["deals", "/?department=deals#catalogue", /1[–-]18 of [\d,]+/],
    ["search", "/?q=shirt", /1[–-]18 of [\d,]+/],
    ["store", "/commerce.html?view=store&id=demo-store", /[\d,]+ items/],
  ]) {
    await page.goto(B + url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const t = await page.evaluate(() => document.body.innerText);
    const m = t.match(re);
    console.log(`count ${name}:`, m ? m[0] : "NOT FOUND");
    out["count_" + name] = m ? m[0] : null;
  }
  // footer BN
  await page.evaluate(() => { localStorage.setItem("nook-market-store-language", "bn"); });
  await page.goto(B + "/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const foot = await page.evaluate(() => { const f = document.querySelector("footer"); return f ? f.innerText.replace(/\n+/g, " | ").slice(0, 500) : "NO FOOTER"; });
  console.log("footer BN:", foot);
  out.footerBn = foot;
  await ctx.close();
}
// --- seller logged-out dialog state ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6000);
  const st = await page.evaluate(() => ({ dialogs: [...document.querySelectorAll("dialog")].map((d) => ({ open: d.open, txt: (d.innerText || "").slice(0, 150).replace(/\n+/g, " | ") })), demoBtns: document.querySelectorAll("[data-demo-login-btn]").length, h1: document.querySelector("#suite-main h1")?.textContent ?? "", mainStart: (document.querySelector("#suite-main")?.innerText || "").slice(0, 200).replace(/\n+/g, " | ") }));
  console.log("seller logged-out:", JSON.stringify(st));
  out.sellerLoggedOut = st;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-seller-loggedout.png" });
  // try demo login if button exists anywhere
  const demo = await page.$("[data-demo-login-btn]");
  if (demo) {
    await demo.click(); await page.waitForTimeout(5000);
    await page.goto(B + "/commerce.html?view=seller&tab=diagnosis", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const diag = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; const m = t.match(/Needs work \d+ · Fair \d+ · Good \d+ · Total \d+/i); return { totals: m ? m[0] : t.slice(0, 250).replace(/\n+/g, " | ") }; });
    console.log("diagnosis:", JSON.stringify(diag));
    out.diagnosis = diag;
  }
  await ctx.close();
}
await browser.close();
// cleanup buyer2
const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
console.log("delete buyer2:", del.status, JSON.stringify(del.j).slice(0, 200));
out.cleanup = { status: del.status, j: del.j };
const relog = await api("/api/v1/auth/login", { method: "POST", body: { email: EMAIL, password: PW } });
console.log("relogin (expect 401):", relog.status);
out.cleanup.reloginStatus = relog.status;
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-follow.json", JSON.stringify(out, null, 2));
console.log("FOLLOW DONE");
