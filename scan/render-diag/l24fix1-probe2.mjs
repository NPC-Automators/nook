// L24 F1 probe2 (pre-fix baseline): NEW P2 empty tracking number + NEW P3
// account-tab buttons 42h @1280. Creates one test buyer + 2 orders via real
// API, ships one carrier-only (no tracking_number) and one with a number.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001/api/v1";
const D = "/home/hatch/workspace/nook/scan/render-diag";
const EMAIL = "l24f1-buyer@nook.test";
const PASS = "L24f1Buyer!1";
const PDP = "00a854be-6820-46db-b84c-54d3145599dd";
const out = {};
async function api(path, method, body, token) {
  const res = await fetch(API + path, { method: method || "GET", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, json };
}
const lg0 = await api("/auth/login", "POST", { email: EMAIL, password: PASS });
const tk0 = (lg0.json.data && lg0.json.data.token) || lg0.json.token;
if (tk0) { const d0 = await api("/auth/account", "DELETE", { password: PASS }, tk0); console.log("cleanup-leftover", d0.status, JSON.stringify(d0.json).slice(0, 120)); }
const reg = await api("/auth/register", "POST", { name: "L24F1 Buyer", email: EMAIL, password: PASS, phone: "01712345678" });
const token = (reg.json.data && reg.json.data.token) || reg.json.token;
console.log("register", reg.status, "hasToken", !!token);
out.register = { status: reg.status, hasToken: !!token };
const sLogin = await api("/auth/login", "POST", { email: "demo-seller@nook.demo", password: "Demo-Seller-2026!" });
const sToken = (sLogin.json.data && sLogin.json.data.token) || sLogin.json.token;
console.log("seller-login", sLogin.status, "hasToken", !!sToken);
const addr = await api("/addresses", "POST", { label: "Home", recipient: "L24F1 Buyer", phone: "01712345678", address_line: "House 12, Road 5, Dhanmondi", city: "Dhaka", state: "Dhaka", country: "Bangladesh", postal_code: "1205", is_default: true }, token);
const addrId = addr.json.data?.id || addr.json.id;
console.log("address", addr.status, addrId);
const prod = await api("/products/" + PDP, "GET", null, token);
const vL = (prod.json.data?.variants || []).find((v) => v.size === "L" || v.name === "L");
async function placeOrder() {
  await api("/cart", "POST", { product_id: PDP, variant_id: vL?.id, quantity: 1 }, token);
  const chk = await api("/checkout", "POST", { address_id: addrId, payment_method: "cod", coupon_codes: [] }, token);
  const orders = await api("/orders", "GET", null, token);
  const o = (orders.json.data?.items || orders.json.items || []).find((x) => x.status === "placed");
  return { chkStatus: chk.status, order: o ? { number: o.order_number, id: o.id, status: o.status } : null };
}
const o1 = await placeOrder();
console.log("order1", JSON.stringify(o1));
out.order1 = o1;
const o2 = await placeOrder();
console.log("order2", JSON.stringify(o2));
out.order2 = o2;
// Ship order1 carrier-only (no tracking_number) and order2 with a real number.
if (o1.order) {
  const s1 = await api(`/seller/orders/${o1.order.id}/status`, "PATCH", { status: "shipped", courier: "Pathao" }, sToken);
  console.log("ship1-carrier-only", s1.status, JSON.stringify(s1.json).slice(0, 200));
  out.ship1 = { status: s1.status };
  const d1 = await api(`/orders/${o1.order.id}`, "GET", null, token);
  console.log("order1-detail-api", JSON.stringify({ carrier: d1.json.data?.carrier, tracking_number: d1.json.data?.tracking_number, status: d1.json.data?.status }));
  out.order1DetailApi = { carrier: d1.json.data?.carrier, tracking_number: d1.json.data?.tracking_number, status: d1.json.data?.status };
}
if (o2.order) {
  const s2 = await api(`/seller/orders/${o2.order.id}/status`, "PATCH", { status: "shipped", tracking_number: "L24F1TRK001", courier: "Pathao" }, sToken);
  console.log("ship2-with-number", s2.status, JSON.stringify(s2.json).slice(0, 200));
  out.ship2 = { status: s2.status };
  const d2 = await api(`/orders/${o2.order.id}`, "GET", null, token);
  out.order2DetailApi = { carrier: d2.json.data?.carrier, tracking_number: d2.json.data?.tracking_number, status: d2.json.data?.status };
}

const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
async function newCtx(w, lang) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => out.pageErrors = [...(out.pageErrors || []), String(e).slice(0, 200)]);
  await p.goto(B + "/", { waitUntil: "domcontentloaded" });
  await p.evaluate(([t, l]) => { try { if (t) localStorage.setItem("nook-token", t); localStorage.setItem("nook-bf-modal", "1"); if (l) localStorage.setItem("nook-market-store-language", l); } catch (e) {} }, [token, lang || null]);
  return { ctx, p };
}
// --- Track modal: carrier-only order (expect empty-number bug pre-fix) ---
for (const [order, tag] of [[o1.order, "carrier-only"], [o2.order, "with-number"]]) {
  if (!order) continue;
  const { ctx, p } = await newCtx(1280);
  await p.goto(B + "/commerce.html?view=order&id=" + order.id, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(4000);
  const detailLine = await p.evaluate(() => {
    const txt = document.body.innerText;
    const line = txt.split("\n").find((l) => /tracking/i.test(l)) ?? null;
    return { line, hasEmptyTracking: /Tracking:\s*Pathao/i.test(txt) || /Tracking number:\s*·/.test(txt) };
  });
  const clicked = await p.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^track order/i.test(x.textContent.trim())); if (b) { b.click(); return true; } return false; });
  await p.waitForTimeout(2500);
  const modal = await p.evaluate(() => { const d = document.querySelector("dialog[open]"); return d ? d.innerText.replace(/\n/g, " | ").slice(0, 600) : "no-modal"; });
  out[`track-${tag}`] = { detailLine, clicked, modal };
  console.log(`track ${tag}: detailLine=${JSON.stringify(detailLine)} clicked=${clicked} modal=${modal.slice(0, 300)}`);
  await p.screenshot({ path: `${D}/l24fix1-track-${tag}-1280.png` });
  await ctx.close();
}
// --- Account tabs @1280: buttons < 44h ---
{
  const { ctx, p } = await newCtx(1280);
  for (const tab of ["overview", "coins", "coupons", "settings", "profile", "addresses"]) {
    await p.goto(B + "/commerce.html?view=account&tab=" + tab, { waitUntil: "domcontentloaded" });
    await p.waitForTimeout(3500);
    const small = await p.evaluate(() => [...document.querySelectorAll("#suite-main button, #suite-main a.pill-dark, #suite-main input[type=submit]")].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 44; }).map((b) => { const r = b.getBoundingClientRect(); const cs = getComputedStyle(b); return { h: Math.round(r.height * 10) / 10, t: (b.textContent || b.value || "").trim().slice(0, 40), cls: String(b.className).slice(0, 60), minH: cs.minHeight, tag: b.tagName }; }));
    out[`account-1280-${tab}`] = small;
    console.log(`account-1280 ${tab}: small=${JSON.stringify(small)}`);
    if (tab === "coins") await p.screenshot({ path: `${D}/l24fix1-account-coins-1280.png` });
  }
  await ctx.close();
}
fs.writeFileSync(`${D}/l24fix1-probe2-baseline.json`, JSON.stringify(out, null, 2));
console.log("wrote l24fix1-probe2-baseline.json (buyer NOT deleted — needed for post-fix verify)");
await browser.close();
