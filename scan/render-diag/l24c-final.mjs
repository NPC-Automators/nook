// L24-C final: PDP review/Q&A body render, reorder (correct address), Diagnosis via demo login.
import { chromium } from "playwright-core";
import fs from "node:fs";
const B = "http://127.0.0.1:3000";
const EMAIL = "l24c-buyer3@nook.test";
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
// --- PDP reviews: whole-document search + click heading ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await page.goto(B + `/commerce.html?view=product&id=${SPYKAR}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4500);
  const before = await page.evaluate(() => {
    const all = document.body.innerText;
    return { f4anywhere: all.includes("F4 review"), f4els: [...document.querySelectorAll("*")].filter((el) => el.children.length === 0 && (el.textContent || "").includes("F4 review")).length, reviewWordCount: (all.match(/review/gi) || []).length, hasLoadMore: /load more reviews|show all reviews|see all reviews/i.test(all) };
  });
  console.log("PDP reviews before click:", JSON.stringify(before));
  out.pdpReviewsBefore = before;
  // click the Reviews heading/tab if it is a link/button
  const revHead = await page.$('#suite-main a:has-text("Customer Reviews"), #suite-main button:has-text("Customer Reviews"), #suite-main h2:has-text("Customer Reviews")');
  console.log("reviews heading clickable el:", !!revHead, revHead ? await revHead.evaluate((el) => el.tagName + "." + (el.className?.toString() || "").slice(0, 40)) : null);
  if (revHead) { await revHead.click().catch((e) => console.log("click err", String(e).slice(0, 100))); await page.waitForTimeout(3000); }
  const after = await page.evaluate(() => {
    const all = document.body.innerText;
    const i = all.search(/Customer Reviews/);
    return { f4anywhere: all.includes("F4 review"), section: i >= 0 ? all.slice(i, i + 900).replace(/\n+/g, " | ") : null };
  });
  console.log("PDP reviews after click:", JSON.stringify(after));
  out.pdpReviewsAfter = after;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-pdp-reviews3.png" });
  // Q&A: any question rendered?
  const qa = await page.evaluate(() => { const all = document.body.innerText; const i = all.search(/Questions & Answers/); return { section: i >= 0 ? all.slice(i, i + 500).replace(/\n+/g, " | ") : null, askPresent: /Ask a question/i.test(all) }; });
  console.log("PDP Q&A:", JSON.stringify(qa));
  out.pdpQA = qa;
  out.pageErrors = errs;
  await ctx.close();
}
// --- order + reorder (correct address incl. country) ---
const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "L24C Buyer3", email: EMAIL, password: PW, phone: "01700000003" } });
const token = reg.j?.data?.token;
console.log("register:", reg.status, "token:", !!token);
const addr = await api("/api/v1/addresses", { method: "POST", token, body: { recipient: "L24C Buyer3", phone: "01700000003", address_line: "House 12, Road 5, Dhanmondi", city: "Dhaka", country: "Bangladesh", is_default: true } });
console.log("address:", addr.status, JSON.stringify(addr.j).slice(0, 200));
const addrId = addr.j?.data?.id || addr.j?.id;
await api("/api/v1/cart", { method: "POST", token, body: { product_id: CHEAP, quantity: 1 } });
const co = await api("/api/v1/checkout", { method: "POST", token, headers: { "Idempotency-Key": crypto.randomUUID() }, body: { address_id: addrId, phone: "01700000003", city: "Dhaka", shipping_method: "standard", payment_method: "cod" } });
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
  const ordTxt = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText || "").slice(0, 350).replace(/\n+/g, " | "));
  console.log("orders:", ordTxt);
  out.ordersPage = ordTxt;
  const reBtn = await page.$('#suite-main button:has-text("Reorder")');
  console.log("reorder btn:", !!reBtn);
  if (reBtn) {
    await api("/api/v1/cart", { method: "DELETE", token });
    await reBtn.click(); await page.waitForTimeout(3000);
    const c = await api("/api/v1/cart", { token });
    console.log("reorder cart:", JSON.stringify(c.j).slice(0, 300));
    out.reorder = c.j;
    await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-reorder3.png" });
  }
  await ctx.close();
}
// --- Diagnosis via demo login (click Sign in -> dialog demo button) ---
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { localStorage.setItem("nook-bf-modal", "1"); });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 160)));
  await page.goto(B + "/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const signin = await page.$('#suite-main button:has-text("Sign in")');
  console.log("signin btn:", !!signin);
  if (signin) { await signin.click(); await page.waitForTimeout(2500); }
  const demo = await page.$("dialog[open] [data-demo-login-btn]");
  console.log("demo btn in dialog:", !!demo);
  if (demo) {
    await demo.click(); await page.waitForTimeout(5000);
    const who = await page.evaluate(() => ({ h1: document.querySelector("#suite-main h1")?.textContent ?? "", token: !!localStorage.getItem("nook-token") }));
    console.log("after demo login:", JSON.stringify(who));
    await page.goto(B + "/commerce.html?view=seller&tab=diagnosis", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const diag = await page.evaluate(() => { const t = document.querySelector("#suite-main")?.innerText || ""; const m = t.match(/Needs work \d+ · Fair \d+ · Good \d+ · Total \d+/i); return { totals: m ? m[0] : t.slice(0, 250).replace(/\n+/g, " | ") }; });
    console.log("diagnosis:", JSON.stringify(diag));
    out.diagnosis = diag;
  }
  out.demoErrors = errs;
  await page.screenshot({ path: "/home/hatch/workspace/nook/scan/render-diag/l24c-diagnosis.png" });
  await ctx.close();
}
await browser.close();
// cleanup buyer3 (order deletes with account)
const del = await api("/api/v1/auth/account", { method: "DELETE", token, body: { password: PW } });
console.log("delete buyer3:", del.status, JSON.stringify(del.j).slice(0, 200));
out.cleanup = { status: del.status, j: del.j };
const relog = await api("/api/v1/auth/login", { method: "POST", body: { email: EMAIL, password: PW } });
console.log("relogin (expect 401):", relog.status);
out.cleanup.reloginStatus = relog.status;
fs.writeFileSync("/home/hatch/workspace/nook/scan/render-diag/l24c-final.json", JSON.stringify(out, null, 2));
console.log("FINAL DONE");
