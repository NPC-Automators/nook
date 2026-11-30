// Merge check: affiliate hero count vs /api/v1/public/stats (quiet DB) + demo login.
import { chromium } from "playwright-core";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).split("\n")[0].slice(0, 200)));
await page.goto("http://127.0.0.1:3000/commerce.html?view=affiliate", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
const aff = await page.evaluate(() => (document.querySelector("#suite-main")?.innerText ?? "").replace(/\n/g, " | ").slice(0, 300));
console.log("affiliate hero:", aff);
const stats = await page.evaluate(async () => { const r = await fetch("/api/v1/public/stats"); return r.json(); });
console.log("stats:", JSON.stringify(stats));
const btn = await page.$('[data-do="seller-demo-login"]');
console.log("demo-login button present on affiliate page:", !!btn);
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3000);
const demo = await page.$('[data-do="seller-demo-login"]');
console.log("demo-login button present on seller page:", !!demo);
if (demo) {
  await demo.click();
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => ({ token: !!localStorage.getItem("nook-token"), head: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 80).replace(/\n/g, " | ") }));
  console.log("AFTER DEMO LOGIN:", JSON.stringify(s));
}
console.log("pageerrors:", JSON.stringify(errs));
await browser.close();
