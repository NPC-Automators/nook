// Q2 Loop 15 — fix 6 MOCKED-DATA render (labelled as such).
// Q1 has NOT landed refund_total in the order/invoice API yet, so this
// creates a REAL buyer + REAL order, then intercepts ONLY the order-detail
// (and invoice) GET to inject the single field Q1 will add
// (refund_total: 234) into the otherwise-real response, and screenshots
// the order page proving the Refund row renders. NOT a real flow.
// Run: node q2-refund-mock.mjs   (cwd: scan/render-diag)
import { chromium } from "playwright-core";
import fs from "node:fs";

const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const stamp = Date.now().toString(36);
const EMAIL = `q2-mock-${stamp}@nook.test`;
const PW = "Q2-Mock-2026!";
const CHEAP_ID = "a43c3661-289f-4ed8-ae45-665f887f0c3e";
const out = { steps: [] };
const step = (name, ok, detail) => { out.steps.push({ name, ok, detail: String(detail ?? "").slice(0, 700) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${String(detail ?? "").slice(0, 300)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.writeFileSync(`${DIR}/q2-mock-email.txt`, EMAIL);

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("dialog", async (d) => { await d.accept(); });
const api = async (path, token, opts = {}) => page.evaluate(async ({ path, token, opts }) => {
  const r = await fetch(path, { headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...opts });
  return { status: r.status, body: await r.text().then((t) => { try { return JSON.parse(t); } catch { return t; } }) };
}, { path, token, opts });

// register buyer via UI
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]'); await sleep(700);
await page.click('[data-account="sign-in"]'); await sleep(1000);
await page.click("[data-auth-switch]"); await sleep(800);
await page.fill('dialog[open] input[name="name"]', "Q2 Mock Buyer");
await page.fill('dialog[open] input[name="email"]', EMAIL);
await page.fill('dialog[open] input[name="password"]', PW);
await page.click('dialog[open] [type="submit"]'); await sleep(3000);
const btok = await page.evaluate(() => Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1] ?? null);
step("mock buyer registered", !!btok, btok ? "token ok" : "no token");

// real order via API cart + UI checkout
await api("/api/v1/cart", btok, { method: "POST", body: JSON.stringify({ product_id: CHEAP_ID, qty: 1 }) });
await page.goto(LOCAL + "/commerce.html?view=checkout", { waitUntil: "domcontentloaded" }); await sleep(4000);
const fill = async (sel, v) => { const el = await page.$(`[data-form="checkout"] ${sel}`); if (el) await el.fill(v); };
await fill('input[name="recipient"]', "Q2 Mock Buyer");
await fill('input[name="phone"]', "01712345678");
await fill('input[name="address"]', "House 1, Road 2, Dhanmondi");
await fill('input[name="zip"]', "1212");
await page.click('[data-form="checkout"] button.solid[type="submit"], [data-form="checkout"] button.solid').catch(() => {});
await sleep(5000);
const orders = await api("/api/v1/orders?per_page=5", btok);
const order = orders?.body?.data?.items?.[0] ?? orders?.body?.items?.[0];
step("real order placed for mock render", !!order?.id, order ? `${order.order_number} total=${order.total}` : "none");
const orderId = order.id;

// intercept ONLY to inject refund_total into the real responses
await page.route(`**/api/v1/orders/${orderId}`, async (route) => {
  const res = await route.fetch();
  const json = await res.json();
  if (json?.data) json.data.refund_total = 234;
  await route.fulfill({ response: res, json });
});
await page.route(`**/api/v1/orders/${orderId}/invoice`, async (route) => {
  const res = await route.fetch();
  const json = await res.json();
  if (json?.data) json.data.refund_total = 234;
  await route.fulfill({ response: res, json });
});
await page.goto(LOCAL + `/commerce.html?view=order&id=${orderId}`, { waitUntil: "domcontentloaded" }); await sleep(4000);
const det = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n+/g, " | "));
console.log("MOCKED-ORDER-PAGE:", det.slice(0, 1500));
const summary = det.split("Order summary")[1] ?? "";
step("MOCKED render: Refund row present in Order summary", /Refund/.test(summary), summary.slice(0, 400));
step("MOCKED render: Refund −৳234 shown", /−?৳234/.test(summary) && /Refund/.test(summary), summary.slice(0, 400));
step("MOCKED render: Total after refund ৳60 shown (294-234)", /Total after refund/.test(summary) && /৳60/.test(summary), summary.slice(0, 400));
await page.screenshot({ path: `${DIR}/q2-order-refund-mocked.png` });

// invoice HTML render check (mocked): open invoice popup via UI button
const invBtn = await page.$('button:has-text("Invoice")');
if (invBtn) {
  await invBtn.click(); await sleep(2500);
  const invText = await page.evaluate(() => document.body.innerText.replace(/\n+/g, " | ").slice(0, 1500));
  console.log("MOCKED-INVOICE-PAGE:", invText.slice(0, 800));
}
await page.unrouteAll({ behavior: "wait" });

// cleanup mock buyer
const del = await api("/api/v1/auth/account", btok, { method: "DELETE", body: JSON.stringify({ password: PW }) });
step("mock buyer deleted via API", del.status === 200, JSON.stringify(del.body).slice(0, 200));
fs.writeFileSync(`${DIR}/q2-refund-mock.json`, JSON.stringify({ ...out, orderId, orderNumber: order?.order_number, mocked: true }, null, 2));
await browser.close();
