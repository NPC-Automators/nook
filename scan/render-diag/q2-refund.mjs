// Q2 Loop 15 verification — fix 6: buyer order refund row.
// Real flow only: register buyer -> add cheap product -> place COD order
// via UI -> open dispute via API -> resolve with refund as demo seller
// (UI demo login, API resolve) -> buyer order page must show Refund row.
// Run: node q2-refund.mjs   (cwd: scan/render-diag)
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const stamp = Date.now().toString(36);
const EMAIL = `q2-refund-${stamp}@nook.test`;
const PW = "Q2-Refund-2026!";
const CHEAP_ID = "a43c3661-289f-4ed8-ae45-665f887f0c3e"; // Navy Thermal Underwear Set, 234
const out = { steps: [], pageErrors: [], consoleErrors: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 700) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.writeFileSync(`${DIR}/q2-refund-email.txt`, EMAIL);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("dialog", async (d) => { await d.accept(); });
page.on("pageerror", (e) => out.pageErrors.push(String(e).slice(0, 300)));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface") && !m.text().includes("ERR_TUNNEL")) out.consoleErrors.push(m.text().slice(0, 300)); });
const api = async (path, token, opts = {}) => page.evaluate(async ({ path, token, opts }) => {
  const r = await fetch(path, { headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...opts });
  return { status: r.status, body: await r.text().then((t) => { try { return JSON.parse(t); } catch { return t; } }) };
}, { path, token, opts });
const buyerToken = async () => page.evaluate(() => Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1] ?? null);

// --- register buyer via UI ---
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]'); await sleep(700);
await page.click('[data-account="sign-in"]'); await sleep(1000);
await page.click("[data-auth-switch]"); await sleep(800);
await page.fill('dialog[open] input[name="name"]', "Q2 Refund Buyer");
await page.fill('dialog[open] input[name="email"]', EMAIL);
await page.fill('dialog[open] input[name="password"]', PW);
await page.click('dialog[open] [type="submit"]'); await sleep(3000);
let btok = await buyerToken();
step("refund buyer registered", !!btok, btok ? "token ok" : "no token");

// --- add cheap product via real API, place COD order via UI checkout ---
const add = await api("/api/v1/cart", btok, { method: "POST", body: JSON.stringify({ product_id: CHEAP_ID, qty: 1 }) });
step("cheap product added to cart via API", add.status === 200 || add.status === 201, JSON.stringify(add).slice(0, 200));
await page.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" }); await sleep(4000);
const coForm = await page.$('[data-form="checkout"]');
step("checkout form present", !!coForm, coForm ? "found" : "missing");
if (coForm) {
  const fill = async (sel, v) => { const el = await page.$(`[data-form="checkout"] ${sel}`); if (el) await el.fill(v); };
  await fill('input[name="recipient"]', "Q2 Refund Buyer");
  await fill('input[name="phone"]', "01712345678");
  await fill('input[name="address"]', "House 1, Road 2, Dhanmondi");
  await fill('input[name="zip"]', "1212");
  const cod = await page.$('[data-form="checkout"] input[name="payment"][value*="cash" i]');
  if (cod) await cod.check().catch(() => {});
  await page.click('[data-form="checkout"] button.solid[type="submit"], [data-form="checkout"] button.solid').catch(() => {});
  await sleep(5000);
}
const orders = await api("/api/v1/orders?per_page=5", btok);
const order = orders?.body?.data?.items?.[0] ?? orders?.body?.items?.[0] ?? null;
console.log("ORDER:", JSON.stringify(order)?.slice(0, 400));
step("order placed (COD)", !!order?.id, order ? `${order.order_number} total=${order.total}` : JSON.stringify(orders).slice(0, 300));
const orderId = order?.id;
const orderNumber = order?.order_number;
fs.writeFileSync(`${DIR}/q2-refund-order.json`, JSON.stringify({ orderId, orderNumber, email: EMAIL }, null, 2));

// --- open dispute as buyer ---
const disp = await api("/api/v1/disputes", btok, { method: "POST", body: JSON.stringify({ order_id: orderId, type: "refund", reason: "Q2 Loop 15 test — item arrived damaged, requesting refund." }) });
console.log("DISPUTE:", JSON.stringify(disp).slice(0, 400));
const disputeId = disp?.body?.data?.id ?? disp?.body?.id;
step("dispute opened (201)", disp.status === 201 && !!disputeId, JSON.stringify(disp).slice(0, 300));

// --- sign out buyer, demo-seller login via UI ---
await page.evaluate(() => { try { localStorage.removeItem("nook-token"); } catch {} });
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]'); await sleep(700);
await page.click('[data-account="sign-in"]'); await sleep(1200);
const demoBtn = await page.$('dialog[open] [data-demo-login-btn="demo-seller@nook.demo"]');
step("demo seller button present", !!demoBtn, demoBtn ? "found" : "missing");
if (demoBtn) { await demoBtn.click(); await sleep(4000); }
const stok = await buyerToken();
const meS = stok ? await api("/api/v1/auth/me", stok) : null;
step("logged in as demo seller", meS?.body?.data?.role === "seller", JSON.stringify(meS?.body?.data)?.slice(0, 200));

// --- resolve dispute with refund as seller ---
const res = await api(`/api/v1/seller/disputes/${disputeId}/resolve`, stok, { method: "POST", body: JSON.stringify({ resolution: "refund", note: "Q2 Loop 15 test resolution." }) });
console.log("RESOLVE:", JSON.stringify(res).slice(0, 500));
step("dispute resolved with refund", res.status === 200, JSON.stringify(res).slice(0, 300));
const refundAmount = res?.body?.data?.refund_amount ?? res?.body?.data?.resolution?.refund_amount ?? null;

// --- back as buyer: check order API + order page ---
await page.evaluate((t) => { try { localStorage.setItem("nook-token", t); } catch {} }, btok);
const od = await api(`/api/v1/orders/${orderId}`, btok);
console.log("ORDER-DETAIL-API:", JSON.stringify(od?.body?.data)?.slice(0, 500));
const apiRefund = od?.body?.data?.refund_total;
step("order API exposes refund_total > 0 (Q1)", typeof apiRefund === "number" && apiRefund > 0, `refund_total=${apiRefund}`);
await page.goto(LOCAL + `/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" }); await sleep(4000);
const det = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n+/g, " | "));
console.log("ORDER-PAGE:", det.slice(0, 1200));
step("order page shows Refund row in Order summary", /Refund/.test(det.split("Order summary")[1] ?? ""), (det.split("Order summary")[1] ?? "").slice(0, 400));
step("order page shows refund amount", apiRefund ? new RegExp(String(apiRefund)).test(det.split("Order summary")[1] ?? "") : false, (det.split("Order summary")[1] ?? "").slice(0, 400));
step("order page shows Total after refund", /Total after refund/.test(det.split("Order summary")[1] ?? ""), (det.split("Order summary")[1] ?? "").slice(0, 400));
await page.screenshot({ path: `${DIR}/q2-order-refund.png` });

// --- invoice check (refund row in printable invoice, if API carries it) ---
const inv = await api(`/api/v1/orders/${orderId}/invoice`, btok);
console.log("INVOICE-API:", JSON.stringify(inv?.body?.data)?.slice(0, 400));
step("invoice API exposes refund_total > 0 (Q1)", typeof inv?.body?.data?.refund_total === "number" && inv.body.data.refund_total > 0, `refund_total=${inv?.body?.data?.refund_total}`);

// --- cleanup: delete buyer via API ---
const del = await api("/api/v1/auth/account", btok, { method: "DELETE", body: JSON.stringify({ password: PW }) });
console.log("DELETE-BUYER:", del.status, JSON.stringify(del.body).slice(0, 200));
step("refund buyer deleted via API", del.status === 200, JSON.stringify(del.body).slice(0, 200));
fs.writeFileSync(`${DIR}/q2-refund.json`, JSON.stringify({ ...out, orderId, orderNumber, disputeId, refundAmount, apiRefund }, null, 2));
console.log("consoleErrors:", JSON.stringify(out.consoleErrors), "pageErrors:", JSON.stringify(out.pageErrors));
await browser.close();
