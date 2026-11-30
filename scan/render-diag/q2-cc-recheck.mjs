import { chromium } from "playwright-core";
import fs from "node:fs";
const DIR = "/home/hatch/workspace/nook/scan/render-diag";
const LOCAL = "http://127.0.0.1:3000";
const out = { steps: [] };
const step = (n, ok, d) => { out.steps.push({ name: n, ok, detail: String(d ?? "").slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"} ${n} :: ${String(d ?? "").slice(0, 250)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
// logged-out
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
await page.goto(LOCAL + "/?view=coupons", { waitUntil: "domcontentloaded" }); await sleep(4000);
const cc = await page.evaluate(() => document.querySelector("#coupon-center-view")?.innerText ?? "");
console.log("CC-LOGGEDOUT:", cc.replace(/\n+/g, " | ").slice(0, 1200));
step("logged-out lists NOOKBF500", /NOOKBF500/.test(cc), cc.slice(0, 300));
step("logged-out lists NOOKBF370", /NOOKBF370/.test(cc), cc.slice(0, 300));
step("logged-out shows Valid until 2026-12-04", /2026-12-04/.test(cc), cc.slice(0, 300));
step("logged-out shows ৳500 OFF + ৳370 OFF", /৳500 OFF/.test(cc) && /৳370 OFF/.test(cc), cc.slice(0, 500));
step("logged-out does NOT say 'No coupons right now'", !/No coupons right now/.test(cc), cc.slice(0, 200));
step("logged-out Coupon Center: 0 page errors", errs.length === 0, JSON.stringify(errs));
await page.screenshot({ path: `${DIR}/q2-coupon-loggedout.png` });
// deals view coupon carousel (logged-out) also gets platform codes
await page.goto(LOCAL + "/?department=deals", { waitUntil: "domcontentloaded" }); await sleep(4000);
const deals = await page.evaluate(() => document.querySelector("#deals-view")?.innerText ?? "");
step("logged-out Deals view coupon carousel shows NOOKBF500/370", /NOOKBF500/.test(deals) && /NOOKBF370/.test(deals), deals.slice(0, 400));
// logged-in (fresh buyer via UI)
const stamp = Date.now().toString(36);
await page.goto(LOCAL + "/", { waitUntil: "domcontentloaded" }); await sleep(3000);
await page.click('[data-header="account"]'); await sleep(700);
await page.click('[data-account="sign-in"]'); await sleep(1000);
await page.click("[data-auth-switch]"); await sleep(800);
await page.fill('dialog[open] input[name="name"]', "Q2 CC Buyer");
await page.fill('dialog[open] input[name="email"]', `q2-cc-${stamp}@nook.test`);
await page.fill('dialog[open] input[name="password"]', "Q2-Cc-2026!");
await page.click('dialog[open] [type="submit"]'); await sleep(3000);
await page.goto(LOCAL + "/?view=coupons", { waitUntil: "domcontentloaded" }); await sleep(3500);
const ccIn = await page.evaluate(() => document.querySelector("#coupon-center-view")?.innerText ?? "");
step("logged-in lists NOOKBF370/500 (wallet path)", /NOOKBF370/.test(ccIn) && /NOOKBF500/.test(ccIn), ccIn.slice(0, 400));
step("logged-in shows Valid until 2026-12-04", /2026-12-04/.test(ccIn), ccIn.slice(0, 300));
await page.screenshot({ path: `${DIR}/q2-coupon-loggedin.png` });
const del = await page.evaluate(async () => {
  const tok = Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1];
  const r = await fetch("/api/v1/auth/account", { method: "DELETE", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ password: "Q2-Cc-2026!" }) });
  return r.status;
});
step("cc buyer deleted", del === 200, "status " + del);
fs.writeFileSync(`${DIR}/q2-cc-recheck.json`, JSON.stringify(out, null, 2));
await browser.close();
