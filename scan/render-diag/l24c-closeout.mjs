// L24-C close-out: QA tab click, reorder w/ full address, Diagnosis totals.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24c-buyer4@nook.test";
const PW = "L24cTest!99";
const CHEAP = "e22e72b3-a13d-49f4-ba3f-3ab1199fd56f";
const SPYKAR = "00a854be-6820-46db-b84c-54d3145599dd";
const out = {};
async function api(path, { method = "GET", token, body, headers } = {}) {
  const r = await fetch(B + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 200) }; }
  return { status: r.status, j };
}
const browser = await chromium.launch({ executablePath: "/home/hatch/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// QA tab
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + `/commerce.html?view=product&id=${SPYKAR}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4500);
  const qaBtn = await page.$('#suite-main button:has-text("Questions & Answers")');
  console.log("qa tab btn:", !!qaBtn);
  if (qaBtn) { await qaBtn.click(); await page.waitForTimeout(3000); }
  const qa = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; const i = t.search(/Questions & Answers/); const j = t.search(/Customer reviews/); return { afterQA: i >= 0 ? t.slice(i, Math.min(t.length, i + 700)).replace(/\n+/g, " | ") : null, askPresent: /Ask a question/i.test(t), qaCount: (t.match(/Questions & Answers[^\n]*/) || [null])[0] }; });
  console.log("QA:", JSON.stringify(qa));
  out.qa = qa;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-pdp-qa.png" });
  await ctx.close();
}
// order + reorder
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24C Buyer4", email: EMAIL, password: PW, phone: "01700000004" } });
const token = reg.j?.data?.token;
console.log("register:", reg.status, "token:", !!token);
const addr = await api("/api/v1/addresses", { method: "POST", token, body: { recipient: "L24C Buyer4", phone: "01700000004", address_line: "House 12, Road 5, Dhanmondi", city: "Dhaka", state: "Dhaka", country: "Bangladesh", postal_code: "1205", is_default: true } });
console.log("address:", addr.status, JSON.stringify(addr.j).slice(0, 200));
const addrId = addr.j?.data?.id || addr.j?.id;
await api("/api/v1/cart", { method: "POST", token, body: { product_id: CHEAP, quantity: 1 } });
const co = await api("/api/v1/checkout", { method: "POST", token, headers: { "Idempotency-Key": crypto.randomUUID() }, body: { address_id: addrId, phone: "01700000004", city: "Dhaka", shipping_method: "standard", payment_method: "cod" } });
console.log("checkout:", co.status, JSON.stringify(co.j).slice(0, 300));
out.checkout = { status: co.status, j: co.j };
const orderNum = co.j?.data?.orders?.[0]?.order_number || co.j?.orders?.[0]?.order_number;
console.log("orderNum:", orderNum);
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { localStorage.setItem("nook-bf-modal", "1"); localStorage.setItem("nook-token", t); }, token);
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=orders", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const reBtn = await page.$('#suite-main button:has-text("Reorder")');
  console.log("reorder btn:", !!reBtn);
  if (reBtn) {
    await api("/api/v1/cart", { method: "DELETE", token });
    await reBtn.click(); await page.waitForTimeout(3000);
    const c = await api("/api/v1/cart", { token });
    console.log("reorder cart:", JSON.stringify(c.j).slice(0, 300));
    out.reorder = c.j;
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-reorder4.png" });
  }
  await ctx.close();
}
// Diagnosis totals (demo login, full text search)
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const signin = await page.$('#suite-main button:has-text("Sign in")');
  if (signin) { await signin.click(); await page.waitForTimeout(2500); }
  const demo = await page.$("dialog[open] [data-demo-login-btn]");
  if (demo) {
    await demo.click(); await page.waitForTimeout(5000);
    await page.goto(B + "/commerce.html?view=seller&tab=diagnosis", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(6000);
    const diag = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; const m = t.match(/Needs work[^\n]*/i); const m2 = t.match(/Total[^\n]*/i); return { needsWork: m ? m[0] : null, totalLine: m2 ? m2[0] : null, len: t.length, head: t.slice(0, 300).replace(/\n+/g, " | ") }; });
    console.log("diagnosis:", JSON.stringify(diag));
    out.diagnosis = diag;
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-diagnosis2.png" });
  } else { console.log("demo btn missing"); out.diagnosis = "NO DEMO BTN"; }
  await ctx.close();
}
await browser.close();
const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
console.log("delete buyer4:", del.status, JSON.stringify(del.j).slice(0, 200));
out.cleanup = { status: del.status, j: del.j };
const relog = await api("/api/v1/auth/login", { method: "POST", body: { email: EMAIL, password: PW } });
console.log("relogin (expect 401):", relog.status);
out.cleanup.reloginStatus = relog.status;
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-closeout.json", JSON.stringify(out, null, 2));
console.log("CLOSEOUT DONE");
