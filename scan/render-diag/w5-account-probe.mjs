// W5: demo-seller login, then account page — expect "Welcome, Demo Seller".
import { chromium } from "playwright-core";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
const t0 = Date.now();
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
await page.click('[data-do="seller-demo-login"]');
await page.waitForTimeout(5000);
console.log(`dashboard at ${Date.now() - t0}ms: ${(await page.evaluate(() => document.querySelector("#suite-main")?.innerText?.slice(0, 120).replace(/\n/g, " | ")))}`);
await page.goto("http://127.0.0.1:3000/commerce.html?view=account", { waitUntil: "domcontentloaded" });
const t1 = Date.now();
let seenAt = null;
for (let i = 0; i < 40; i++) {
  const txt = await page.evaluate(() => document.querySelector("#suite-main, #main, main")?.innerText ?? "");
  if (/Welcome, Demo Seller/i.test(txt) && seenAt === null) { seenAt = Date.now() - t1; break; }
  await page.waitForTimeout(250);
}
const final = await page.evaluate(() => document.querySelector("#suite-main, #main, main")?.innerText?.slice(0, 300).replace(/\n/g, " | "));
console.log(`account "Welcome, Demo Seller" at ${seenAt}ms after DCL; main: ${final}`);
console.log("pageErrors:", JSON.stringify(errs));
await browser.close();
