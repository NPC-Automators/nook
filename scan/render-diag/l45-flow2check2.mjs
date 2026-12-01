// L45 coordinator re-probe #2 (correct endpoints — flow2check#1 used the
// documented-wrong POST /orders + /cart/items):
// (a) POST /checkout with vs without coupon_code NOOKBF370
// (b) PDP Q&A tab: click "Questions & Answers" tab, then look for Ask affordance
import { chromium } from "playwright-core";
import fs from "fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const EXE = "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { loop: 45, lane: "l45-flow2check2", errors: [], checkoutCoupon: {}, qaTab: {} };
async function api(method, p, token, body) {
  const r = await fetch(API + p, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
async function buyer(tag, withCoupon) {
  const email = `l45a-f2d-${tag}-${Date.now()}@nook.test`;
  const pw = "L45a-F2d-2026!";
  const reg = await api("POST", "/auth/register", null, { email, password: pw, name: "L45A F2D " + tag });
  const tok = reg.j.data?.token;
  const prod = await (await fetch(API + "/products?per_page=1")).json();
  const pid = prod.items?.[0]?.id;
  const cart = await api("POST", "/cart", tok, { product_id: pid, quantity: 1 });
  const addr = await api("POST", "/addresses", tok, { label: "Home", recipient: "L45A F2D", phone: "01700000001", address_line: "1 Test Road", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1205" });
  const addrId = addr.j.data?.id ?? addr.j.id;
  const body = { address_id: addrId, payment_method: "cod" };
  if (withCoupon) body.coupon_code = "NOOKBF370";
  const place = await api("POST", "/checkout", tok, body);
  const ord = place.j.data?.orders?.[0];
  const res = { cartStatus: cart.status, addrStatus: addr.status, status: place.status, orderNo: ord?.order_number ?? null, orderId: ord?.id ?? null, discount: ord?.discount_total ?? null, total: ord?.total ?? null, bodyStart: JSON.stringify(place.j).slice(0, 250) };
  if (ord?.id) { const c = await api("POST", `/orders/${ord.id}/cancel`, tok, {}); res.cancelStatus = c.status; }
  const del = await api("DELETE", "/auth/account", tok, { password: pw });
  const relogin = await api("POST", "/auth/login", null, { email, password: pw });
  res.cleanup = { delete: del.status, relogin: relogin.status };
  return res;
}
out.checkoutCoupon.withoutCoupon = await buyer("nocoupon", false);
out.checkoutCoupon.withCoupon = await buyer("coupon", true);
// (b) Q&A tab
{
  const login = await api("POST", "/auth/login", null, { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
  const tok = login.j.data?.token;
  const browser = await chromium.launch({ executablePath: EXE, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(({ t }) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-market-store-language", "en"); localStorage.setItem("nook-bf-modal", "1"); } catch (e) {} }, { t: tok });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => out.errors.push("pageerror: " + String(e).slice(0, 160)));
  const prod = await (await fetch(API + "/products?per_page=1")).json();
  const pid = prod.items?.[0]?.id;
  await page.goto(B + `/commerce.html?view=product&id=${encodeURIComponent(pid)}`, { waitUntil: "domcontentloaded" });
  await sleep(4500);
  const clicked = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#suite-main button, #suite-main a, #suite-main [role=tab]")].find((x) => /Questions & Answers/.test(x.innerText || ""));
    if (el) { el.click(); return (el.innerText || "").trim().slice(0, 40); }
    return null;
  });
  await sleep(2500);
  out.qaTab = { clicked, ...(await page.evaluate(() => {
    const t = document.querySelector("#suite-main")?.innerText ?? "";
    const i = t.search(/Questions & Answers/);
    const askBtns = [...document.querySelectorAll("#suite-main button, #suite-main a")].filter((x) => /ask/i.test(x.innerText || "") || /ask/i.test(x.getAttribute("aria-label") || "")).map((x) => ({ txt: (x.innerText || "").trim().slice(0, 40), aria: x.getAttribute("aria-label") }));
    const qaSection = i >= 0 ? t.slice(i, i + 800) : "";
    return { hasQA: i >= 0, qaSection, askBtns, hasTextarea: !!document.querySelector("#suite-main textarea"), dialogOpen: !!document.querySelector("dialog[open]") };
  })) };
  await ctx.close();
  await browser.close();
}
fs.writeFileSync(OUT + "l45-flow2check2.json", JSON.stringify(out, null, 2));
console.log("L45-flow2check2 done:", JSON.stringify(out, null, 2).slice(0, 3500));
