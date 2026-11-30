// L14 fix verification (render half 2): dispute modal stays open after
// seller reply (with the reply visible), Diagnosis copy on a 0-product
// store, then cleanup (cancel order, delete test buyers).
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";
const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "/home/hatch/workspace/nook/scan/render-diag/";
const PW = "L14fix-Test-2026!";
const BUYER = "l14fix-buyer-mx35lkpn@nook.test";
const BUYER2A = "l14fix-buyer2-mx35p6hm@nook.test"; // crashed R1 run
const BUYER2B = "l14fix-buyer2-mx35q8xy@nook.test"; // completed R1 run
const ORDER_NO = "NK-20261130-0061";
const REPLY = "L14 fix verification reply — checking the replacement is on its way.";
const log = [];
const step = (n, d) => { log.push({ n, ...d }); console.log("##", n, JSON.stringify(d).slice(0, 800)); };
const api = async (path, method = "GET", body, token) => {
  const r = await fetch(`${API}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, text: t.slice(0, 300) };
};
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

// ---------- 1. dispute modal: seller replies, modal must stay open ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  pg.on("dialog", (d) => d.dismiss());
  await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(3000);
  const demoBtn = pg.locator('[data-do="seller-demo-login"]').first();
  if (await demoBtn.count()) { await demoBtn.click(); await pg.waitForTimeout(5000); }
  const me = await pg.evaluate(async () => { const t = localStorage.getItem("nook-token"); const r = await fetch("/api/v1/auth/me", { headers: t ? { Authorization: "Bearer " + t } : {} }); const j = await r.json().catch(() => null); return j?.data; });
  step("dispute-seller-login", { role: me?.role, email: me?.email });
  // Returns & disputes tab via sidebar link.
  const tab = pg.locator('a:has-text("Returns & disputes")').first();
  if (await tab.count()) { await tab.click(); await pg.waitForTimeout(4000); }
  else { await pg.goto(BASE + "/commerce.html?view=seller&tab=returns", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(4000); }
  const row = pg.locator(`text=${ORDER_NO}`).first();
  step("dispute-row", { count: await row.count() });
  if (await row.count()) { await row.click(); await pg.waitForTimeout(4000); }
  const modalOpen1 = await pg.evaluate(() => !!document.querySelector("dialog[open]"));
  const modalTitle1 = await pg.evaluate(() => document.querySelector("#modal-title")?.textContent ?? null);
  step("dispute-modal-open", { open: modalOpen1, title: modalTitle1 });
  const form = pg.locator('form[data-form="seller-dispute-reply"]');
  step("dispute-reply-form", { count: await form.count() });
  if (await form.count()) {
    await form.locator('textarea[name="text"]').fill(REPLY);
    await form.locator('button[type="submit"]').click();
    await pg.waitForTimeout(5000);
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

// ---------- 2. Diagnosis on a 0-product store ----------
{
  const RUN = Date.now().toString(36);
  const sellerEmail = `l14fix-seller3-${RUN}@nook.test`;
  const r = await api("/api/v1/seller/register", "POST", { account: { name: "L14 Fix Seller3", email: sellerEmail, password: PW, phone: "01712345678" }, store_type: "marketplace", agreement_accepted: true, store: { name: `L14 Fix Store3 ${RUN}`, slug: `l14fix-store3-${RUN}`, description: "0-product diagnosis check" }, payout: { method: "bKash", account: "01712345678" } }, null);
  step("diag-seller-register", { status: r.status, ok: !!r.json?.data?.token });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  pg.on("dialog", (d) => d.dismiss());
  await pg.goto(BASE + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(2500);
  // Sign in via the Seller Center sign-in button -> login modal.
  const signin = pg.locator('[data-do="seller-sign-in"]').first();
  if (await signin.count()) { await signin.click(); await pg.waitForTimeout(1500); }
  const form = pg.locator('form[data-auth-form="login"]');
  if (await form.count()) {
    await form.locator('input[name="email"]').fill(sellerEmail);
    await form.locator('input[name="password"]').fill(PW);
    await form.locator('button[type="submit"]').click();
    await pg.waitForTimeout(4000);
  }
  const me = await pg.evaluate(async () => { const t = localStorage.getItem("nook-token"); const r = await fetch("/api/v1/auth/me", { headers: t ? { Authorization: "Bearer " + t } : {} }); const j = await r.json().catch(() => null); return j?.data; });
  step("diag-seller-login", { role: me?.role, email: me?.email });
  await pg.goto(BASE + "/commerce.html?view=seller&tab=products&sub=diagnosis", { waitUntil: "domcontentloaded" }); await pg.waitForTimeout(5000);
  const text = await pg.evaluate(() => document.body.innerText);
  step("diag-0-product", {
    hasNewCopy: /You have no listings yet/.test(text),
    hasOldCopy: /No listings need work right now/.test(text),
    verdict: /You have no listings yet/.test(text) && !/No listings need work right now/.test(text) ? "FIXED" : "CHECK",
  });
  await pg.screenshot({ path: OUT + "l14fix-diagnosis-0.png" });
  // Cleanup: delete this seller (no orders, no products — allowed).
  const tok = await pg.evaluate(() => localStorage.getItem("nook-token"));
  const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, tok);
  step("diag-seller-delete", { status: del.status, deleted: del.json?.data?.deleted });
  await ctx.close();
}

// ---------- 3. cleanup: cancel order, delete test buyers ----------
{
  const login = async (email) => (await api("/api/v1/auth/login", "POST", { email, password: PW })).json?.data?.token ?? null;
  const buyerTok = await login(BUYER);
  step("cleanup-buyer-login", { ok: !!buyerTok });
  if (buyerTok) {
    const orders = await api("/api/v1/orders", "GET", null, buyerTok);
    const mine = (orders.json?.items ?? []).find((o) => o.order_number === ORDER_NO);
    step("cleanup-find-order", { found: !!mine, id: mine?.id ?? null, status: mine?.status });
    if (mine) {
      const c = await api(`/api/v1/orders/${encodeURIComponent(mine.id)}/cancel`, "POST", {}, buyerTok);
      step("cleanup-cancel-order", { status: c.status });
    }
    const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, buyerTok);
    step("cleanup-delete-buyer", { status: del.status, deleted: del.json?.data?.deleted });
    const again = await api("/api/v1/auth/login", "POST", { email: BUYER, password: PW });
    step("cleanup-buyer-gone", { loginStatus: again.status });
  }
  for (const email of [BUYER2A, BUYER2B]) {
    const t = await login(email);
    if (!t) { step("cleanup-buyer2-gone-already", { email, loginStatus: 401 }); continue; }
    const del = await api("/api/v1/auth/account", "DELETE", { password: PW }, t);
    step("cleanup-delete-buyer2", { email, status: del.status });
  }
}
await browser.close();
writeFileSync(OUT + "l14fix-render2.json", JSON.stringify({ log }, null, 2));
console.log("WROTE", OUT + "l14fix-render2.json");
