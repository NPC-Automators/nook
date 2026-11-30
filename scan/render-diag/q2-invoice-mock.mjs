// Q2 Loop 15 — fix 6 invoice modal + print-popup MOCKED render (labelled).
// Same setup as q2-refund-mock.mjs: REAL buyer + REAL order, intercept ONLY
// the invoice GET to inject refund_total: 234 (the field Q1 will add).
// Verifies the Invoice modal AND the Print-invoice popup both show Refund.
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const stamp = Date.now().toString(36);
const EMAIL = `q2-inv-${stamp}@nook.test`;
const PW = "Q2-Inv-2026!";
const CHEAP_ID = "a43c3661-289f-4ed8-ae45-665f887f0c3e";
const out = { steps: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 700) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("dialog", async (d) => { await d.accept(); });
const api = async (path, token, opts = {}) => page.evaluate(async ({ path, token, opts }) => {
  const r = await fetch(path, { headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...opts });
  return { status: r.status, body: await r.text().then((t) => { try { return JSON.parse(t); } catch { return t; } }) };
}, { path, token, opts });

await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]'); await sleep(700);
await page.click('[data-account="sign-in"]'); await sleep(1000);
await page.click("[data-auth-switch]"); await sleep(800);
await page.fill('dialog[open] input[name="name"]', "Q2 Inv Buyer");
await page.fill('dialog[open] input[name="email"]', EMAIL);
await page.fill('dialog[open] input[name="password"]', PW);
await page.click('dialog[open] [type="submit"]'); await sleep(3000);
const btok = await page.evaluate(() => Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1] ?? null);
await api("/api/v1/cart", btok, { method: "POST", body: JSON.stringify({ product_id: CHEAP_ID, qty: 1 }) });
await page.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" }); await sleep(4000);
const fill = async (sel, v) => { const el = await page.$(`[data-form="checkout"] ${sel}`); if (el) await el.fill(v); };
await fill('input[name="recipient"]', "Q2 Inv Buyer");
await fill('input[name="phone"]', "01712345678");
await fill('input[name="address"]', "House 1, Road 2, Dhanmondi");
await fill('input[name="zip"]', "1212");
await page.click('[data-form="checkout"] button.solid[type="submit"], [data-form="checkout"] button.solid').catch(() => {});
await sleep(5000);
const orders = await api("/api/v1/orders?per_page=5", btok);
const order = orders?.body?.data?.items?.[0] ?? orders?.body?.items?.[0];
step("real order placed for invoice mock", !!order?.id, order ? order.order_number : "none");
const orderId = order.id;

await page.route(`**/api/v1/orders/${orderId}/invoice`, async (route) => {
  const res = await route.fetch();
  const json = await res.json();
  if (json?.data) json.data.refund_total = 234;
  await route.fulfill({ response: res, json });
});
await page.goto(LOCAL + `/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" }); await sleep(4000);
const invBtn = await page.$('button:has-text("Invoice")');
step("Invoice button present", !!invBtn, invBtn ? "found" : "missing");
if (invBtn) await invBtn.click();
await sleep(2500);
const modalText = await page.evaluate(() => (document.querySelector("dialog[open]")?.innerText ?? "").replace(/\n+/g, " | "));
console.log("MOCKED-INVOICE-MODAL:", modalText.slice(0, 800));
step("MOCKED invoice modal shows Refund −৳234", /Refund/.test(modalText) && /−?৳234/.test(modalText), modalText.slice(0, 500));
step("MOCKED invoice modal shows Total after refund ৳60", /Total after refund/.test(modalText) && /৳60/.test(modalText), modalText.slice(0, 500));
await page.screenshot({ path: `${DIR}/q2-invoice-modal-mocked.png` });

// print popup
const [popup] = await Promise.all([
  page.waitForEvent("popup", { timeout: 8000 }).catch(() => null),
  page.click('dialog[open] button:has-text("Print invoice")').catch(() => {}),
]);
if (popup) {
  await sleep(1500);
  const popText = await popup.evaluate(() => document.body.innerText.replace(/\n+/g, " | "));
  console.log("MOCKED-PRINT-POPUP:", popText.slice(0, 800));
  step("MOCKED print popup shows Refund −৳234", /Refund/.test(popText) && /−?৳234/.test(popText), popText.slice(0, 500));
  step("MOCKED print popup shows Total after refund ৳60", /Total after refund/.test(popText) && /৳60/.test(popText), popText.slice(0, 500));
  await popup.screenshot({ path: `${DIR}/q2-invoice-print-mocked.png` }).catch(() => {});
} else {
  step("MOCKED print popup opened", false, "no popup event (pop-ups may be blocked in headless); modal path verified above");
}
await page.unrouteAll({ behavior: "wait" });
const del = await api("/api/v1/auth/account", btok, { method: "DELETE", body: JSON.stringify({ password: PW }) });
step("invoice mock buyer deleted via API", del.status === 200, JSON.stringify(del.body).slice(0, 200));
fs.writeFileSync(`${DIR}/q2-invoice-mock.json`, JSON.stringify({ ...out, orderId, mocked: true }, null, 2));
await browser.close();
