// L45-A buyer flow-3 (follow-up to flow2 gaps — all verified by hand in the real browser):
// (a) checkout WITH coupon via the REAL endpoint POST /checkout + coupon_code
//     (flow2 used POST /orders = 405, documented wrong-endpoint artifact);
// (b) orders list/detail + reorder after a real placed order;
// (c) search SORT actually reorders (flow2 hit the department <select>, not sort);
// (d) Q&A ask form via the "Questions & Answers" tab (flow2 never opened the tab);
// (e) Recently viewed on home in the SAME context as the PDP visit;
// (f) Wishlist via the real tab param tab=saved (flow2 used tab=wishlist).
// Real Chromium (headless_shell-1148), local :3000. No backend changes, no push.
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 45, lane: "l45a-flow3", errors: [], qa: {}, wishlist: {}, recentlyViewed: {}, sort: {}, checkoutCoupon: {}, orders: {}, cleanup: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const email = `l45a-flow3-${Date.now()}@nook.test`;
const pw = "L45a-Flow3-2026!";
const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L45A Flow3" });
const tok = reg.j.data?.token;
out.register = { status: reg.status, hasToken: !!tok };
if (!tok) { fs.writeFileSync(OUT + "l45a-flow3.json", JSON.stringify(out, null, 2)); await browser.close(); console.log("flow3: register failed"); process.exit(0); }
const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L45A Flow3", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
const addrId = addr.j.data?.id ?? null;
out.address = { status: addr.status, addrId };
const PID = "00a854be-6820-46db-b84c-54d3145599dd";
const PDP = B + `/commerce.html?view=product&id=${PID}`;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(({ t, l }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", l); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok, l: "en" });
const page = await ctx.newPage();
page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));

// ---------- (d) Q&A ask form via tab ----------
await page.goto(PDP, { waitUntil: "domcontentloaded" });
await sleep(4500);
const qaTab = await page.evaluate(() => {
  const b = [...document.querySelectorAll("#suite-main button, #suite-main [role=tab], #suite-main a")].find((x) => /Questions & Answers/i.test(x.innerText || ""));
  if (b) { b.click(); return (b.innerText || "").trim().slice(0, 40); } return null;
});
await sleep(2000);
out.qa = { tabClicked: qaTab, ...(await page.evaluate(() => {
  const form = document.querySelector("form[data-form='qa-ask']");
  return {
    formPresent: !!form,
    hasTextarea: !!form?.querySelector("textarea[name=question]"),
    submitText: form?.querySelector("button[type=submit]")?.innerText?.trim() ?? null,
    note: (form?.innerText ?? "").slice(0, 160),
    qaListText: (document.querySelector("#qa-list")?.innerText ?? "").slice(0, 120),
  };
})) };
// ---------- (f) wishlist save + tab=saved ----------
const wish = await page.evaluate(() => {
  const b = [...document.querySelectorAll("#suite-main button")].find((x) => /Save to wishlist/i.test(x.innerText || ""));
  if (b) { b.click(); return true; } return false;
});
await sleep(1500);
out.wishlist.saved = { clicked: wish };
await page.goto(B + "/commerce.html?view=account&tab=saved", { waitUntil: "domcontentloaded" });
await sleep(3500);
out.wishlist.tab = await page.evaluate(() => {
  const t = document.querySelector("#suite-main")?.innerText ?? "";
  return { url: location.href, len: t.length, hasSpykar: /Spykar/.test(t), snippet: t.slice(0, 300) };
});
// ---------- (e) recently viewed, SAME context ----------
await page.goto(PDP, { waitUntil: "domcontentloaded" });
await sleep(4000);
await page.goto(B + "/", { waitUntil: "domcontentloaded" });
await sleep(4500);
out.recentlyViewed = await page.evaluate(() => {
  const t = document.body.innerText || "";
  const m = t.match(/Recently viewed[\s\S]{0,200}/i);
  return { hasSection: /Recently viewed/i.test(t), snippet: (m || [""])[0].slice(0, 200), hasSpykar: /Spykar/.test(t) };
});
// ---------- (c) search sort actually reorders ----------
await page.goto(B + "/?q=sneakers", { waitUntil: "domcontentloaded" });
await sleep(4000);
const pricesBefore = await page.evaluate(() => [...document.querySelectorAll(".product-card")].slice(0, 3).map((c) => (c.innerText.match(/৳[\d,]+/) || [null])[0]));
// find the sort control: a <select> whose options include "Price: low to high", or a sort button/menu
const sortInfo = await page.evaluate(() => {
  const sels = [...document.querySelectorAll("select")].map((s) => ({ opts: [...s.options].map((o) => o.text) }));
  const sortSel = sels.findIndex((s) => s.opts.some((o) => /Price: low to high/i.test(o)));
  return { selects: sels.map((s) => s.opts.slice(0, 3)), sortSelIndex: sortSel };
});
let sortApplied = null;
if (sortInfo.sortSelIndex >= 0) {
  sortApplied = await page.evaluate((idx) => {
    const s = document.querySelectorAll("select")[idx];
    const opt = [...s.options].find((o) => /Price: low to high/i.test(o.text));
    if (!opt) return null;
    s.value = opt.value; s.dispatchEvent(new Event("change", { bubbles: true }));
    return { value: opt.value, label: opt.text };
  }, sortInfo.sortSelIndex);
  await sleep(3000);
} else {
  // try a sort button/menu
  sortApplied = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => /^sort/i.test((x.innerText || "").trim()));
    if (b) { b.click(); return { via: "button", label: b.innerText.trim().slice(0, 30) }; }
    return null;
  });
  await sleep(1500);
  if (sortApplied?.via === "button") {
    const picked = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button, [role=option], li")].find((x) => /Price: low to high/i.test(x.innerText || ""));
      if (b) { b.click(); return true; } return false;
    });
    sortApplied.picked = picked;
    await sleep(3000);
  }
}
const pricesAfter = await page.evaluate(() => [...document.querySelectorAll(".product-card")].slice(0, 5).map((c) => (c.innerText.match(/৳[\d,]+/) || [null])[0]));
const nums = pricesAfter.map((p) => p ? parseInt(p.replace(/[৳,]/g, ""), 10) : null);
out.sort = { pricesBefore, sortInfo, sortApplied, pricesAfter, ascending: nums.every((n, i) => i === 0 || n === null || nums[i - 1] === null || n >= nums[i - 1]) };
// ---------- (a) checkout WITH coupon via POST /checkout ----------
const cartAdd = await api("POST", "/cart", tok, { product_id: PID, quantity: 1 });
out.checkoutCoupon.cartAdd = { status: cartAdd.status };
const place = await api("POST", "/checkout", tok, { address_id: addrId, payment_method: "cod", coupon_code: "NOOKBF370" });
const ord = place.j.data?.orders?.[0];
out.checkoutCoupon.placeOrder = { status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null, subtotal: ord?.subtotal ?? null, discount: ord?.discount_total ?? null, total: ord?.total ?? null, bodyStart: JSON.stringify(place.j).slice(0, 400) };
out.orders.placed = { orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null };
// ---------- (b) orders list/detail + reorder ----------
if (ord?.order_number) {
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await sleep(4000);
  out.orders.list = await page.evaluate((no) => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { hasOrder: t.includes(no), len: t.length, snippet: t.slice(0, 400) };
  }, ord.order_number);
  const opened = await page.evaluate((no) => {
    const els = [...document.querySelectorAll("#suite-main a, #suite-main button, #suite-main tr, #suite-main [role=button]")].filter((x) => (x.innerText || "").includes(no));
    if (els.length) { els[0].click(); return (els[0].innerText || "").trim().slice(0, 60); } return null;
  }, ord.order_number);
  await sleep(3000);
  out.orders.detail = { clicked: opened, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    return { url: location.href, len: t.length, hasReorder: /reorder|buy again/i.test(t), hasCancel: /cancel/i.test(t), snippet: t.slice(0, 350) };
  })) };
  if (out.orders.detail.hasReorder) {
    // clear cart first so reorder effect is measurable
    await api("DELETE", "/cart", tok).catch(() => {});
    const re = await page.evaluate(() => {
      const b = [...document.querySelectorAll("#suite-main button, #suite-main a")].find((x) => /reorder|buy again/i.test(x.innerText || ""));
      if (b) { b.click(); return (b.innerText || "").trim().slice(0, 30); } return null;
    });
    await sleep(2500);
    const cart = await api("GET", "/cart", tok);
    out.orders.reorder = { clicked: re, cartStatus: cart.status, cartBody: JSON.stringify(cart.j).slice(0, 300) };
  } else out.orders.reorder = { clicked: false, reason: "no reorder control on detail" };
}
// ---------- cleanup: cancel by UUID + delete buyer ----------
if (out.orders.placed.orderId) {
  const cancel = await api("POST", `/orders/${out.orders.placed.orderId}/cancel`, tok, {});
  out.cleanup.cancelByUuid = { status: cancel.status };
}
const del = await api("DELETE", "/auth/account", tok, { password: pw });
const relogin = await api("POST", "/auth/login", null, { email, password: pw });
out.cleanup.delete = { status: del.status, reloginStatus: relogin.status };
fs.writeFileSync(OUT + "l45a-flow3.json", JSON.stringify(out, null, 2));
await browser.close();
console.log("L45-A flow3 done. errors:", JSON.stringify(out.errors));
console.log("qa:", JSON.stringify(out.qa));
console.log("wishlist:", JSON.stringify(out.wishlist));
console.log("recentlyViewed:", JSON.stringify(out.recentlyViewed));
console.log("sort:", JSON.stringify(out.sort));
console.log("checkoutCoupon:", JSON.stringify(out.checkoutCoupon));
console.log("orders:", JSON.stringify(out.orders).slice(0, 700));
console.log("cleanup:", JSON.stringify(out.cleanup));
