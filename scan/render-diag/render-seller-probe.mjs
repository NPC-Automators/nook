// Probe seller-page role resolution over time (fresh browser, logged out).
import { chromium } from "playwright-core";

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR: " + (e.stack || String(e)).split("\n").slice(0, 3).join(" | ")));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("huggingface")) console.log("CONSOLE-ERROR: " + m.text().slice(0, 200)); });
await page.goto("http://127.0.0.1:3000/commerce.html?view=seller", { waitUntil: "domcontentloaded" });
for (const t of [1000, 3000, 8000]) {
  await page.waitForTimeout(t === 1000 ? 1000 : t - (t === 3000 ? 1000 : 3000));
  const s = await page.evaluate(() => ({
    mainHead: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 160).replace(/\n/g, " | "),
    lsKeys: Object.keys(localStorage),
    lsCache: (localStorage.getItem("nook-market-seller-api-cache") || "").slice(0, 200),
  }));
  console.log(`t=${t}ms main: ${s.mainHead}`);
  console.log(`  lsKeys: ${JSON.stringify(s.lsKeys)} cache: ${s.lsCache}`);
}
// Now click the demo-seller button if present and watch the login.
const btn = await page.$('[data-do="seller-demo-login"]');
console.log("demo-login button present:", !!btn);
if (btn) {
  await btn.click();
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => ({
    url: location.href,
    mainHead: (document.querySelector("#suite-main")?.innerText ?? "").slice(0, 220).replace(/\n/g, " | "),
    token: !!localStorage.getItem("nook-token"),
  }));
  console.log("AFTER DEMO LOGIN: " + JSON.stringify(s));
}
await browser.close();
