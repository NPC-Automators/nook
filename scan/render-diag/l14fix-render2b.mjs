// L14 fix verification (render half 2b): dispute modal retest — the
// Returns tab has Returns / Disputes sub-tabs; the dispute rows live
// under "Disputes (4 open)". Fresh buyer+order+dispute, then seller
// replies in the modal; modal must stay open with the reply visible.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const PW = "L14fix-Test-2026!";
const RUN = Date.now().toString(36);
const BUYER = `l14fix-buyer3-${RUN}@nook.test`;
const DEMO_PROD = "a43c3661-289f-4ed8-ae45-665f887f0c3e";
const REPLY = "L14 fix verification reply 2 — checking the replacement is on its way.";
const log = [];
const step = (n, d) => { log.push({ n, ...d }); console.log("##", n, JSON.stringify(d).slice(0, 800)); };
const api = async (path, method = "GET", body, token) => {
  const r = await fetch(`${API}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 300) };
};
// ---- setup: buyer + order + dispute on Demo Store ----
const reg = await api("/api/v1/auth/register", "POST", { email: BUYER, password: PW, name: "L14 Fix Buyer3", phone: "01712345678" });
const buyerTok = reg.json?.data?.token ?? null;
step("setup-buyer", { status: reg.status, ok: !!buyerTok, email: BUYER });
let orderId = null, orderNumber = null, disputeId = null;
{
  const a = await api("/api/v1/addresses", "POST", { label: "Home", recipient: "L14 Fix Buyer3", phone: "01712345678", address_line: "1 Fix Street", city: "Dhaka", country: "Bangladesh", state: "Dhaka", postal_code: "1212", is_default: true }, buyerTok);
  const addressId = a.json?.data?.id ?? null;
  step("setup-address", { status: a.status, ok: !!addressId });
  await api("/api/v1/cart", "POST", { product_id: DEMO_PROD, qty: 1 }, buyerTok);
  const co = await api("/api/v1/checkout", "POST", { address_id: addressId, phone: "01712345678", shipping_method: "standard", payment_method: "cod" }, buyerTok);
  const orders = co.json?.data?.orders ?? [];
  orderId = orders[0]?.id ?? null; orderNumber = orders[0]?.order_number ?? null;
  step("setup-order", { status: co.status, number: orderNumber });
  const d = await api("/api/v1/disputes", "POST", { order_id: orderId, type: "not_received", reason: "L14 fix verification dispute 2 — order has not arrived." }, buyerTok);
  disputeId = d.json?.data?.id ?? null;
  step("setup-dispute", { status: d.status, id: disputeId });
}
// ---- seller UI: open dispute modal, reply, modal must stay open ----
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  pg.on("dialog", (d) => d.dismiss());
  await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(3000);
  const demoBtn = pg.locator('[data-do="seller-demo-login"]').first();
  if (await demoBtn.count()) { await demoBtn.click(); await pg.waitForTimeout(5000); }
  await pg.goto(BASE + "/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(5000);
  const dispTab = pg.locator('a:has-text("Disputes (")').first();
  step("disputes-tab", { count: await dispTab.count() });
  if (await dispTab.count()) { await dispTab.click(); await pg.waitForTimeout(5000); }
  const row = pg.locator("tr", { hasText: orderNumber }).locator('button[data-do="seller-dispute"]').first();
  step("dispute-row", { count: await row.count() });
  if (await row.count()) { await row.click(); await pg.waitForTimeout(5000); }
  const modalOpen1 = await pg.evaluate(() => !!document.querySelector("dialog[open]"));
  const modalTitle1 = await pg.evaluate(() => document.querySelector("#modal-title")?.textContent ?? null);
  step("dispute-modal-open", { open: modalOpen1, title: modalTitle1 });
  const form = pg.locator('form[data-form="seller-dispute-reply"]');
  step("dispute-reply-form", { count: await form.count() });
  if (await form.count()) {
    await form.locator('textarea[name="text"]').fill(REPLY);
    await form.locator("button").first().click();
    await pg.waitForTimeout(6000);
    const modalOpen2 = await pg.evaluate(() => !!document.querySelector("dialog[open]"));
    const modalText = await pg.evaluate(() => document.querySelector("#modal-content")?.innerText ?? "");
    step("dispute-modal-after-reply", {
      stillOpen: modalOpen2,
      replyVisible: modalText.includes(REPLY),
      statusWaiting: /Waiting on the buyer/.test(modalText),
      verdict: modalOpen2 && modalText.includes(REPLY) ? "FIXED" : "STILL CLOSES / REPLY MISSING",
    });
    await pg.screenshot({ path: OUT + "l14fix-dispute-after-reply.png" });
  }
  await ctx.close();
}
// ---- cleanup: cancel order, delete buyer ----
{
  if (buyerTok && orderId) {
    const c = await api(`/api/v1/orders/${encodeURIComponent(orderId)}/cancel`, "POST", {}, buyerTok);
    step("cleanup-cancel-order", { status: c.status });
    const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, buyerTok);
    step("cleanup-delete-buyer", { status: del.status, deleted: del.json?.data?.deleted });
    const again = await api("/api/v1/auth/login", "POST", { email: BUYER, password: PW });
    step("cleanup-buyer-gone", { loginStatus: again.status });
  }
}
await browser.close();
writeFileSync(OUT + "l14fix-render2b.json", JSON.stringify({ buyer: BUYER, orderNumber, disputeId, log }, null, 2));
console.log("WROTE", OUT + "l14fix-render2b.json");
