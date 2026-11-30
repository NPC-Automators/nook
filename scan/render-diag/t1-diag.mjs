// T1: attribute the "Missing } in template expression" pageErrors to URLs,
// and reproduce the blank seller page as a fresh buyer.
import { chromium } from "playwright-core";
import fs from "node:fs";
const OUT = "/home/hatch/workspace/nook/scan/render-diag";
const BASE = "http://127.0.0.1:3000";
const API = "/api/v1";
const errors = [];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });

async function visit(page, url, label) {
  errors.length = 0;
  await page.goto(BASE + url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  const state = await page.evaluate(() => ({
    headerHtml: (document.querySelector("#suite-header")?.innerHTML || "").length,
    mainHtml: (document.querySelector("#suite-main")?.innerHTML || "").length,
    mainText: (document.querySelector("#suite-main")?.textContent || "").trim().slice(0, 200),
    bodyText: document.body.textContent.trim().slice(0, 120),
  }));
  console.log(label, url, "errors:", JSON.stringify(errors), "header:", state.headerHtml, "main:", state.mainHtml, "mainText:", JSON.stringify(state.mainText));
  return state;
}

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => errors.push({ msg: String(e).split("\n")[0], stack: String(e.stack || "").split("\n").slice(0, 4).join(" | ") }));
page.on("console", (m) => { if (m.type() === "error") console.log("  console-error:", String(m.text()).slice(0, 160)); });

await visit(page, "/", "home-loggedout");
await visit(page, "/commerce.html?view=account", "account-loggedout");
await visit(page, "/commerce.html?view=checkout", "checkout-loggedout");
await visit(page, "/commerce.html?view=seller", "seller-loggedout");
for (let s = 1; s <= 6; s++) await visit(page, `/commerce.html?view=seller-register&step=${s}`, `reg-step${s}-loggedout`);

// Fresh buyer via real API, then seller page
const email = `t1-diag-${Date.now()}@nook.test`;
const password = "T1diag-Test1!";
const reg = await page.evaluate(async ({ email, password, API }) => {
  const r = await fetch(API + "/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, name: "T1 Diag Buyer" }) });
  const j = await r.json().catch(() => ({}));
  const tok = j.token || j.data?.token;
  if (tok) localStorage.setItem("nook-token", tok);
  return { status: r.status, hasToken: !!tok };
}, { email, password, API });
console.log("buyer register:", JSON.stringify(reg));
await visit(page, "/commerce.html?view=seller", "seller-as-fresh-buyer");
await page.waitForTimeout(3000);
await visit(page, "/commerce.html?view=seller", "seller-as-fresh-buyer-again");
await page.screenshot({ path: `${OUT}/t1-diag-seller-as-buyer.png` });
// Demo login from seller page as buyer
const demoBtn = await page.$('[data-do="seller-demo-login"]');
console.log("demo button present:", !!demoBtn);
if (demoBtn) {
  errors.length = 0;
  await demoBtn.click();
  await page.waitForTimeout(5000);
  console.log("after demo click:", page.url(), "errors:", JSON.stringify(errors));
  await page.screenshot({ path: `${OUT}/t1-diag-seller-after-demo.png` });
}
// Cleanup buyer (if still buyer) or demo session: login as buyer via API and delete
const del = await page.evaluate(async ({ email, password, API }) => {
  const lr = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  const lj = await lr.json().catch(() => ({}));
  const tok = lj.token || lj.data?.token;
  if (!tok) return { loginStatus: lr.status };
  const r = await fetch(API + "/auth/account", { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok }, body: JSON.stringify({ password }) });
  return { loginStatus: lr.status, deleteStatus: r.status, body: (await r.text()).slice(0, 120) };
}, { email, password, API });
console.log("cleanup:", JSON.stringify(del));
await browser.close();
