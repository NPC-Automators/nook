// L45 coordinator decisive re-probe for flow2 soft spots:
// (a) POST /orders with vs without coupon_code (flow2 got 405 with it)
// (b) PDP Q&A ask affordance while logged in (flow2 found no Ask button)
// (c) Recently-viewed account tab (flow2 found no section on home)
// Real Chromium for (b)/(c); API calls for (a) — same method as l45a-order.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 45, lane: "l45-flow2check", errors: [], coupon405: {}, qaAsk: {}, recentlyViewed: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
async function makeBuyer(tag) {
  const email = `l45a-f2c-${tag}-${Date.now()}@nook.test`;
  const pw = "L45a-F2c-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L45A F2C " + tag });
  const tok = reg.j.data?.token;
  const prod = await (await fetch(B + "/api/v1/products?per_page=1")).json();
  const pid = prod.items?.[0]?.id;
  const cart = await api("POST", "/cart/items", tok, { product_id: pid, quantity: 1 });
  const addr = await api("POST", "/addresses", tok, { label: "Home", name: "L45A F2C", phone: "01700000001", address: "1 Test Road", city: "Dhaka", area: "Dhanmondi", postal_code: "1205", recipient: "L45A F2C" });
  return { email, pw, tok, addrId: addr.j.data?.id ?? addr.j.id, cartStatus: cart.status, addrStatus: addr.status };
}
async function cleanupBuyer(b, orderId) {
  if (orderId) { const c = await api("POST", `/orders/${orderId}/cancel`, b.tok, {}); out.coupon405["cancel_" + b.email.slice(0, 12)] = c.status; }
  const del = await api("DELETE", "/auth/account", b.tok, { password: b.pw });
  const relogin = await api("POST", "/auth/login", null, { email: b.email, password: b.pw });
  return { delete: del.status, relogin: relogin.status };
}
// (a) without coupon_code
{
  const b = await makeBuyer("nocoupon");
  const place = await api("POST", "/orders", b.tok, { address_id: b.addrId, payment_method: "cod" });
  const ord = place.j.data?.orders?.[0];
  out.coupon405.withoutCoupon = { cartStatus: b.cartStatus, addrStatus: b.addrStatus, status: place.status, orderNo: ord?.order_number ?? null, bodyStart: JSON.stringify(place.j).slice(0, 200) };
  out.coupon405.cleanup1 = await cleanupBuyer(b, ord?.id);
}
// (a) with coupon_code
{
  const b = await makeBuyer("coupon");
  const place = await api("POST", "/orders", b.tok, { address_id: b.addrId, payment_method: "cod", coupon_code: "NOOKBF370" });
  const ord = place.j.data?.orders?.[0];
  out.coupon405.withCoupon = { cartStatus: b.cartStatus, addrStatus: b.addrStatus, status: place.status, orderNo: ord?.order_number ?? null, discount: ord?.discount_total ?? null, total: ord?.total ?? null, bodyStart: JSON.stringify(place.j).slice(0, 300) };
  out.coupon405.cleanup2 = await cleanupBuyer(b, ord?.id);
}
// (b)+(c) browser
{
  const login = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
  const tok = login.j.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  const prod = await (await fetch(B + "/api/v1/products?per_page=1")).json();
  const pid = prod.items?.[0]?.id;
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4500);
  out.qaAsk = await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const qaIdx = t.search(/Questions & Answers/);
    const qaText = qaIdx >= 0 ? t.slice(qaIdx, qaIdx + 600) : "";
    const askBtns = [...document.querySelectorAll("#suite-main button, #suite-main a")].filter((x) => /ask/i.test(x.innerText || "") || /ask/i.test(x.getAttribute("aria-label") || "")).map((x) => ({ txt: (x.innerText || "").trim().slice(0, 40), aria: x.getAttribute("aria-label") }));
    return { hasQA: qaIdx >= 0, qaText, askBtns, allBtnCount: document.querySelectorAll("#suite-main button").length };
  });
  // recently viewed tab: find its nav link, visit it
  await page.goto(B + "/commerce.html?view=account", { waitUntil: "domcontentloaded" });
  await sleep(3500);
  const rv = await page.evaluate(() => {
    const links = [...document.querySelectorAll("#suite-main a")].filter((a) => /recently viewed/i.test(a.innerText || ""));
    return links.map((a) => ({ txt: (a.innerText || "").trim(), href: a.getAttribute("href") }));
  });
  out.recentlyViewed.navLinks = rv;
  if (rv.length) {
    const href = rv[0].href;
    await page.goto(new URL(href, B).href, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    out.recentlyViewed.tab = await page.evaluate(() => ({ url: location.href, len: (document.querySelector("#suite-main")?.innerText ?? "").length, snippet: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 400) }));
  }
  await ctx.close();
  await browser.close();
}
fs.writeFileSync(OUT + "l45-flow2check.json", JSON.stringify(out, null, 2));
console.log("L45-flow2check done:", JSON.stringify(out, null, 2).slice(0, 4000));
